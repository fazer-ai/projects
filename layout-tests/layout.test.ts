import { afterAll, beforeAll, describe, expect } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { Glob, type Subprocess, spawn } from "bun";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Locator,
  type Page,
  request,
  webkit,
} from "playwright";
import { createRoutesFromChildren } from "react-router";
import { appRoutes } from "@/client/routes";
import { NAME_MAX_LENGTH } from "@/shared/handles";
import { createOrganization } from "@/shared/organizations";
import {
  DELETION_REASON_MAX_LENGTH,
  ORGANIZATION_NAME_MAX_LENGTH,
} from "@/shared/text-limits";
import { describeIntegration, prisma } from "@/tests/utils/integration-db";
import { dropOtherOrganizations } from "../integration-tests/helpers/organizations";
import {
  createHuman,
  createKeyByCookie,
  sessionCookieFor,
} from "../integration-tests/helpers/principals";
import { TODAY_FILTER } from "../integration-tests/helpers/search";
import { deadlineScope, deadlineTest } from "./helpers/deadline";
import { centerOf, mouseDrag, touchDrag, trackRequests } from "./helpers/drag";
import {
  LAYOUT_ROUTES,
  type LayoutSeed,
  type LayoutVisit,
  routeLeaves,
} from "./helpers/layout-pages";
import { occlusions } from "./helpers/occlusion";

// NOTE: #1144, from fullstack#794. Every test of this file gets a deadline that fires before Bun's
// timeout, which would kill the shared browser and the layout servers with the test
// (helpers/deadline.ts). A test's last argument is its own budget, as before, and a browser a test
// launches goes through `owns`.
const { scope: deadline, owns } = deadlineScope(() => browser);
const test = deadlineTest(deadline);

// NOTE: fazer-ai/projects#194. The unit suite runs in happy-dom, which has no layout, so a layer
// that paints over a control (#97, #194: a sticky header's strip over the toolbar) passes every
// test and is only ever caught by someone looking at the screen. This file opens the real app in
// Chromium, with data, at phone and desktop widths in both themes, and fails naming each control
// something paints over. The first block pins the detector itself on fixtures.
//
// It needs Chromium (`bunx playwright install chromium`). Without it the file skips locally and
// fails in CI, like the database: a skipped layout check proves nothing.
//
// It lives in its own root, `layout-tests/`, because CI's pull-request and main runs leave it out:
// it runs once a night on main (layout-nightly.yml), in the pre-commit hook with PRECOMMIT_LAYOUT=1
// when the change reaches what it sweeps, and in `bun check` (docs/testing.md, "Layout is checked in
// a real browser").
const browserInstalled = existsSync(chromium.executablePath());
if (!browserInstalled && process.env.CI) {
  throw new Error(
    "Chromium is not installed (bunx playwright install --with-deps chromium). In CI this is a hard failure: a skipped layout check proves nothing.",
  );
}

// NOTE: fazer-ai/projects#198. Every route the app registers is swept above or exempted with a
// reason in the layout table. The routes come from the tree the app renders (`appRoutes`, read
// through react-router), not from reading the source, so a path built from a constant counts and
// a route left in a comment does not. These run without Chromium or a database.
describe("the layout table covers the app's routes", () => {
  const registered = routeLeaves(createRoutesFromChildren(appRoutes));

  test("every route the app registers is swept or exempted with a reason", () => {
    expect(registered.length).toBeGreaterThan(20);
    expect(registered.filter((path) => !(path in LAYOUT_ROUTES))).toEqual([]);
  });

  test("the table names no route the app does not register", () => {
    expect(
      Object.keys(LAYOUT_ROUTES).filter((path) => !registered.includes(path)),
    ).toEqual([]);
  });

  test("an exemption says why", () => {
    for (const [path, entry] of Object.entries(LAYOUT_ROUTES)) {
      if ("exempt" in entry) {
        expect(`${path}: ${entry.exempt.trim()}`).toMatch(/: .{10,}/);
      }
    }
  });

  // NOTE: the tree above is only the app's routes if no other file adds one. `ViewRoutes` takes no
  // children, and only these files may import react-router's route-declaring exports (verificador on
  // #199: a `<Route>` beside `appRoutes` in App.tsx was registered and the fence passed).
  test("no file outside routes.tsx declares a route", async () => {
    const allowed: Record<string, string[]> = {
      // NOTE: fazer-ai/projects#1019. routes.tsx is the table, so it may also turn it into route
      // objects (`createRoutesFromChildren`, for `routePattern`).
      "src/client/routes.tsx": ["Route", "createRoutesFromChildren"],
      "src/client/components/ViewRoutes.tsx": ["Routes"],
    };
    const declaring = new Set([
      "Route",
      "Routes",
      "useRoutes",
      "createRoutesFromChildren",
      "createRoutesFromElements",
      "createBrowserRouter",
      "createHashRouter",
      "createMemoryRouter",
      "RouterProvider",
    ]);
    const offenders: string[] = [];
    for await (const file of new Glob("src/client/**/*.{ts,tsx}").scan(".")) {
      const source = await Bun.file(file).text();
      for (const [, names] of source.matchAll(
        /import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']react-router(?:-dom)?["']/g,
      )) {
        for (const name of (names ?? "").split(",")) {
          const imported = name
            .trim()
            .split(/\s+as\s+/)[0]
            ?.replace(/^type\s+/, "");
          if (
            imported &&
            declaring.has(imported) &&
            !allowed[file]?.includes(imported)
          ) {
            offenders.push(`${file}: ${imported}`);
          }
        }
      }
      if (/import\s*\*\s*as\s+\w+\s*from\s*["']react-router/.test(source)) {
        offenders.push(`${file}: namespace import of react-router`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("route leaves join a child to its parent and give an index route its parent's path", () => {
    expect(
      routeLeaves([
        { path: "/a", children: [{ index: true }, { path: "b" }] },
        { path: "/c" },
      ]),
    ).toEqual(["/a", "/a/b", "/c"]);
  });
});

let browser: Browser;
beforeAll(async () => {
  if (browserInstalled) browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

async function fixture(html: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 400, height: 300 } });
  await page.setContent(`<!doctype html><body style="margin:0">${html}</body>`);
  return page;
}

describe.skipIf(!browserInstalled)("the occlusion detector", () => {
  test("names a control that a decorative layer with pointer-events: none paints over", async () => {
    const page = await fixture(`
      <div style="padding:20px">
        <button style="height:30px">Todas</button>
        <div style="position:relative;margin-top:8px">
          <div style="position:absolute;bottom:100%;left:0;right:0;height:16px;background:#222;pointer-events:none"></div>
          <h2 style="margin:0">Atrasadas</h2>
        </div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "Todas"');
  });

  test("leaves alone a covered control nobody can see, one scrolled out of its scroller (with paint where it would be), a link wrapped inside its painted paragraph, and a clean layout", async () => {
    const page = await fixture(`
      <div style="padding:20px">
        <button style="visibility:hidden">Hidden</button>
        <div style="position:relative;height:40px;overflow:auto">
          <div style="height:200px"><button style="margin-top:150px">Below the fold</button></div>
        </div>
        <div style="height:160px;background:#eee"></div>
        <button>Plain</button>
        <p style="width:120px;margin:0;background:#fff">Some words <a href="#y">a link that wraps onto the next line</a></p>
        <div style="position:absolute;top:20px;left:20px;width:80px;height:20px;background:#222"></div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toEqual([]);
  });

  test("looks under a transparent layer for an opaque one covering the control", async () => {
    const page = await fixture(`
      <div style="padding:20px;position:relative">
        <button>Buried</button>
        <div style="position:absolute;inset:0;background:#222"></div>
        <div style="position:absolute;inset:0"></div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "Buried"');
  });

  test("a glyph the control's wrapper draws over it is part of it; a stuck sticky column over scrolled content is by design", async () => {
    const page = await fixture(`
      <div style="padding:20px">
        <span style="position:relative;display:inline-block;width:20px;height:20px">
          <input type="checkbox" style="width:20px;height:20px;margin:0" aria-label="Done">
          <svg aria-hidden="true" style="position:absolute;inset:0;margin:auto;width:12px;height:12px;pointer-events:none" viewBox="0 0 20 20"><path d="M2 10 L8 16 L18 4" stroke="#000" fill="none"/></svg>
        </span>
        <div id="chart" style="position:relative;width:200px;height:60px;overflow:auto">
          <div style="width:600px;height:40px;position:relative">
            <div style="position:sticky;left:0;width:80px;height:40px;background:#ddd;z-index:2">Title</div>
            <button style="position:absolute;left:150px;top:5px;width:100px">Bar</button>
          </div>
        </div>
      </div>`);
    await page.evaluate(() => {
      const chart = document.getElementById("chart");
      if (chart) chart.scrollLeft = 120;
    });
    const found = await occlusions(page);
    await page.close();
    expect(found).toEqual([]);
  });

  test("opaque black is paint, and a painted layer at opacity 0 is not", async () => {
    const page = await fixture(`
      <div style="padding:20px;position:relative">
        <button>Under black</button>
        <div style="position:absolute;inset:0;background:rgb(0, 0, 0)"></div>
      </div>
      <div style="padding:20px;position:relative">
        <button>Under nothing</button>
        <div style="position:absolute;inset:0;opacity:0"><div style="position:absolute;inset:0;background:#222"></div></div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "Under black"');
  });

  test("a control inside an invisible ancestor is not examined, a hidden or transparent pseudo-element is not paint, a shown one is, and one painted beside the control is not", async () => {
    const page = await fixture(`
      <div style="padding:8px;position:relative">
        <div style="opacity:0"><button>Inside nothing</button></div>
        <div style="position:absolute;inset:0;background:#222"></div>
      </div>
      <style>
        .row { position: relative; padding: 8px }
        .cover { position: absolute; inset: 0 }
        .cover::after { content: ""; position: absolute; inset: 0; background: #222 }
        .faded::after { opacity: 0 }
        .hidden::after { visibility: hidden }
      </style>
      <div class="row"><button>Under a faded pseudo</button><div class="cover faded"></div></div>
      <div class="row"><button>Under a hidden pseudo</button><div class="cover hidden"></div></div>
      <div class="row"><button>Under a shown pseudo</button><div class="cover"></div></div>
      <div class="row"><button>Beside a pseudo</button><div class="cover beside"></div></div>
      <style>.beside::after { inset: 0 0 0 auto; width: 8px }</style>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "Under a shown pseudo"');
  });

  test("a wrapper's pseudo-element over its own control is a cover; a sibling's background below a positioned control is not, even with a transparent pseudo above it", async () => {
    const page = await fixture(`
      <style>
        .wrap { position: relative; padding: 8px }
        .wrap::after { content: ""; position: absolute; inset: 0; background: #222 }
        .row { position: relative; padding: 8px }
        .sibling { position: absolute; inset: 0; background: #222 }
        .sibling::after { content: ""; position: absolute; inset: 0; z-index: 2 }
      </style>
      <div class="wrap"><button>Under its wrapper's pseudo</button></div>
      <div class="row"><div class="sibling"></div><button style="position:relative;z-index:1">Above a sibling</button></div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain(`button "Under its wrapper's pseudo"`);
  });

  test("a sibling graphic that spans the control is a cover, not the control's glyph", async () => {
    const page = await fixture(`
      <span style="position:relative;display:inline-flex;margin:20px">
        <button style="height:30px">Under an image</button>
        <svg aria-hidden="true" style="position:absolute;inset:0;width:100%;height:100%"><rect width="100%" height="100%" fill="#222"/></svg>
      </span>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "Under an image"');
  });

  test("a sticky header in a scroller moved only sideways is not stuck, so it still covers", async () => {
    const page = await fixture(`
      <div id="chart" style="width:200px;height:120px;overflow:auto">
        <div style="width:600px;position:relative">
          <div style="position:sticky;top:0;z-index:1;height:30px;background:#ddd">Header</div>
          <button style="position:relative;top:-10px;left:150px">Under the header</button>
          <div style="height:200px"></div>
        </div>
      </div>`);
    await page.evaluate(() => {
      const chart = document.getElementById("chart");
      if (chart) chart.scrollLeft = 100;
    });
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "Under the header"');
  });

  test("a 1px overlap is a cover, and a layer that only touches the control on a fractional edge is not", async () => {
    const page = await fixture(`
      <div style="position:relative;padding-top:20.875px">
        <button style="height:30px;display:block">Overlapped by one pixel</button>
        <div style="position:absolute;left:0;right:0;top:49.875px;height:16px;background:#222"></div>
      </div>
      <div style="position:relative;padding-top:20.875px">
        <button style="height:30px;display:block">Touched</button>
        <div style="position:absolute;left:0;right:0;top:50.875px;height:16px;background:#222"></div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "Overlapped by one pixel"');
  });

  test("a link that wraps is sampled on its own line boxes, not beside its shorter last line", async () => {
    const page = await fixture(`
      <p style="width:160px;margin:20px;font:16px/20px sans-serif">
        <a href="#">a long link that wraps two</a><button style="background:#222;color:#fff;border:0;height:20px;width:110px">Next</button>
      </p>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toEqual([]);
  });

  test("with a modal layer open only the active layer is examined, and an open popover is not a cover of what is under it", async () => {
    const page = await fixture(`
      <div aria-hidden="true" style="padding:8px"><button>Behind the dialog</button></div>
      <div inert style="padding:8px"><button>Behind the drawer</button></div>
      <div style="position:fixed;inset:0;background:rgb(0 0 0 / 0.5)"></div>
      <div role="dialog" style="position:fixed;top:120px;left:20px;padding:8px;background:#fff">
        <div style="position:relative">
          <button>In the dialog</button>
          <div style="position:absolute;inset:0;background:#222"></div>
        </div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "In the dialog"');
  });

  test("with a dialog open the page behind it is not examined even when nothing marks it hidden", async () => {
    const page = await fixture(`
      <div aria-live="polite"></div>
      <div style="padding:8px"><button>Behind an unmarked dialog</button></div>
      <div style="position:fixed;inset:0;background:rgb(0 0 0 / 0.5)"></div>
      <div role="dialog" style="position:fixed;top:120px;left:20px;padding:8px;background:#fff">
        <button>Free in the dialog</button>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toEqual([]);
  });

  test("a subtree marked inert or aria-hidden is not examined, with no dialog open", async () => {
    const page = await fixture(`
      <div inert style="position:relative;padding:8px">
        <button>Inert</button>
        <div style="position:absolute;inset:0;background:#222"></div>
      </div>
      <div aria-hidden="true" style="position:relative;padding:8px">
        <button>Hidden from assistive tech</button>
        <div style="position:absolute;inset:0;background:#222"></div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toEqual([]);
  });

  test("a segment whose radio is visually hidden is examined through its label", async () => {
    const page = await fixture(`
      <style>.sr { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }</style>
      <div style="position:relative;margin:20px;display:inline-flex">
        <label style="padding:6px 10px"><input class="sr" type="radio" name="g" checked>Status</label>
        <div style="position:absolute;inset:0;background:#222"></div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('label "Status"');
  });

  test("a pixel cut off by a scroller's border is clipped, not covered", async () => {
    const page = await fixture(`
      <div style="margin:20px;display:flex;overflow-x:auto;overflow-y:hidden;border-bottom:1px solid #999">
        <button style="margin-bottom:-1px;border:0;border-bottom:2px solid #36c;padding:8px 12px;background:transparent">Tab</button>
      </div>
      <div style="position:fixed;inset:0;z-index:-1;background:#eee"></div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toEqual([]);
  });

  test("an open popover covers the page by design, and a control inside it is still examined", async () => {
    const page = await fixture(`
      <div style="padding:8px"><button>Under the popover</button></div>
      <div data-radix-popper-content-wrapper style="position:fixed;top:0;left:0;width:300px">
        <div style="background:#fff;padding:40px 8px 8px">
          <div style="position:relative">
            <button>In the popover</button>
            <div style="position:absolute;inset:0;background:#222"></div>
          </div>
        </div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('button "In the popover"');
  });

  test("a transparent layer on top is not paint", async () => {
    const page = await fixture(`
      <div style="padding:20px;position:relative">
        <button>Under glass</button>
        <div style="position:absolute;inset:0"></div>
      </div>`);
    const found = await occlusions(page);
    await page.close();
    expect(found).toEqual([]);
  });
});

const WIDTHS = [390, 768, 1280];
const THEMES = ["light", "dark"] as const;

// NOTE: the spawned server talks to nothing outside this machine. It inherits the developer's
// environment, and jobs are off, so nothing is sent. The log level is pinned to info
// because `bootServer` reads the bound port from the startup line, which a quieter level drops
// (Codex r6 on #195).
export function layoutServerEnv(
  base: Record<string, string | undefined>,
  port: number,
): Record<string, string | undefined> {
  return {
    ...base,
    NODE_ENV: "development",
    PORT: String(port),
    PUBLIC_URL: `http://localhost:${port}`,
    DATABASE_URL: base.TEST_DATABASE_URL ?? "",
    JOBS_ENABLED: "false",
    LOG_LEVEL: "info",
    // NOTE: the seed registers an OAuth client to reach the consent screen, which a developer's
    // `MCP_DCR_ENABLED=false` would refuse (Codex r1 on #199).
    MCP_DCR_ENABLED: "true",
    // NOTE: the Admin's community section is swept by the note it shows with the plans off, which a
    // developer's `PLANS_ENABLED=true` would replace (Codex r4 on #986).
    PLANS_ENABLED: "false",
    // NOTE: fazer-ai/projects#654. The bug reports are off by default, and their screens (the panel,
    // Settings → Reports, the Admin's two sections) are swept with them on.
    BUG_REPORTS_ENABLED: "true",
  };
}

test("the layout server runs no jobs and logs its startup line", () => {
  const env = layoutServerEnv(
    {
      JOBS_ENABLED: "true",
      LOG_LEVEL: "silent",
      MCP_DCR_ENABLED: "false",
      PLANS_ENABLED: "true",
      TEST_DATABASE_URL: "postgres://x/projects_test",
    },
    4100,
  );
  expect(env.JOBS_ENABLED).toBe("false");
  expect(env.DATABASE_URL).toBe("postgres://x/projects_test");
  expect(env.LOG_LEVEL).toBe("info");
  expect(env.MCP_DCR_ENABLED).toBe("true");
  expect(env.PLANS_ENABLED).toBe("false");
  expect(env.BUG_REPORTS_ENABLED).toBe("true");
});

// NOTE: Chromium refuses some ports outright (ERR_UNSAFE_PORT: 4045, 5060, 6000, 6665-6669, 10080
// among them), and none sits above 10080. The range starts well past it, and the entrypoint's walk
// to the next port on EADDRINUSE only goes up (Codex r4 on #195).
export function layoutPort(random = Math.random): number {
  return 20_000 + Math.floor(random() * 10_000);
}

test("the layout server's port is one Chromium will open", () => {
  expect(layoutPort(() => 0)).toBe(20_000);
  expect(layoutPort(() => 0.9999)).toBeLessThan(30_000);
});

// NOTE: fazer-ai/projects#316. A slow CI runner, reproduced: `LAYOUT_CPU_THROTTLE=8` runs the
// page's main thread eight times slower (Chromium's own CPU throttling, the DevTools one), so a
// wait that holds only on a fast machine fails here too. Unset, nothing is throttled.
const CPU_THROTTLE = Number(process.env.LAYOUT_CPU_THROTTLE ?? "1");

async function throttleCpu(context: BrowserContext, page: Page) {
  if (!(CPU_THROTTLE > 1)) return;
  const cdp = await context.newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: CPU_THROTTLE });
}

type BeforePaint = { __beforePaint: (read: () => void) => void };

// NOTE: fazer-ai/projects#612 and #615. Gives every page of `context` `window.__beforePaint(read)`,
// which calls `read` once in every frame, as the last script before that frame is painted: in a
// ResizeObserver created from the frame's requestAnimationFrame, on a 1px probe, whose first report
// always comes, after every observer created earlier (the app's own, which move what they watch).
// A read in a message posted from requestAnimationFrame comes after the paint, but not always
// before the next frame's work: on a slow main thread a task that ran first (an answer landing, a
// render that yielded, an exit animation moving on) had changed the page, and the read saw what no
// frame painted. Measured at 8x CPU throttling, the bell's panel closing with eight notifications
// read 0.007 for the frame painted at full opacity, then 0 and gone, so 7 runs in 10 found it
// "never painted".
async function readBeforePaint(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    (window as unknown as BeforePaint).__beforePaint = (read) => {
      const probe = document.createElement("div");
      probe.style.cssText =
        "position:fixed;left:0;top:0;width:1px;height:1px;pointer-events:none";
      document.documentElement.appendChild(probe);
      const tick = () => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          read();
        });
        observer.observe(probe);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    };
  });
}

// NOTE: fazer-ai/projects#316. The task panel has finished loading the task when its detail says
// so (`data-task-loaded`, the task's id). That is what an open waits on, with no ceiling of its own:
// a ceiling per open (15 s) was a budget, and a slow CI runner spent it on one of the toast test's
// eight opens. A panel that never loads still fails, at the test's own timeout, which is a ceiling
// on a hang; one that loaded without the control a step needs fails at once, on that control.
async function taskPanelLoaded(page: Page, taskId?: string) {
  const which = taskId === undefined ? "" : `="${taskId}"`;
  await page
    .locator(`[role="dialog"] [data-task-loaded${which}]`)
    .first()
    .waitFor({ timeout: 0 });
}

// NOTE: a control of the loaded task's detail, rendered in the same commit as `data-task-loaded`,
// so it is on screen the moment that is: read at once, with no wait of its own (#316).
async function inLoadedPanel(control: Locator, what: string) {
  if (!(await control.first().isVisible())) {
    throw new Error(`the loaded task panel shows no ${what}`);
  }
}

const servers: Subprocess[] = [];
let origin = "";

async function bootServer(): Promise<string> {
  const port = layoutPort();
  const child = spawn({
    cmd: ["bun", "src/index.ts"],
    env: layoutServerEnv(process.env, port),
    stdout: "pipe",
    stderr: "pipe",
  });
  servers.push(child);
  // NOTE: the entrypoint walks to the next port on EADDRINUSE, so the bound port is read back from
  // its own log line (the same reading as scripts/dev-smoke.ts).
  let output = "";
  return await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`server did not start:\n${output.slice(-2000)}`)),
      30_000,
    );
    const scan = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) {
        output += new TextDecoder().decode(chunk);
        const match = output.match(/running on http:\/\/[^:\s]+:(\d+)/);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(`http://localhost:${match[1]}`);
        }
      }
    };
    void scan(child.stdout as ReadableStream<Uint8Array>);
    void scan(child.stderr as ReadableStream<Uint8Array>);
  });
}

// NOTE: through Playwright's own HTTP client: the test process's `fetch` is happy-dom's (the
// preload installs it), which drops a `cookie` header like a browser would.
async function call(
  cookie: string,
  path: string,
  body?: unknown,
  method: "post" | "put" = "post",
) {
  const client = await request.newContext({
    extraHTTPHeaders: { cookie },
  });
  try {
    const res =
      body === undefined
        ? await client.get(`${origin}${path}`)
        : await client[method](`${origin}${path}`, { data: body });
    if (!res.ok())
      throw new Error(`${path}: ${res.status()} ${await res.text()}`);
    return await res.json();
  } finally {
    await client.dispose();
  }
}

async function post(cookie: string, path: string, body: unknown) {
  return (await call(cookie, path, body)) as { id: string };
}

// NOTE: every section My tasks can show (overdue, today, upcoming, undated), a project with a
// subproject and tasks in more than one status, so the list, the Kanban and the Gantt all draw; a
// saved view, and an OAuth client whose authorize request lands on the consent screen.
async function seed(cookie: string): Promise<LayoutSeed> {
  // NOTE: assigned by id: the REST body has no `assigneeHandles` (that is the MCP tools' spelling)
  // and drops it in silence, which left every task here unassigned, "mine" only by who created it,
  // and a person's page (fazer-ai/projects#248), which lists what is assigned, with nothing on it.
  const me = (await call(cookie, "/api/v1/me")) as { user: { id: string } };
  // NOTE: on the person's calendar (createHuman's America/Sao_Paulo), not UTC's: from 21:00 there
  // the UTC date is already tomorrow, and "Today A" would land in Upcoming (Codex r3 on #195).
  const calendar = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
  });
  const day = (offset: number) =>
    calendar.format(new Date(Date.now() + offset * 86_400_000));
  const project = await post(cookie, "/api/v1/projects", {
    title: "Layout",
  });
  await post(cookie, "/api/v1/projects", {
    title: "Sub",
    parentId: project.id,
  });
  // NOTE: spread over the open statuses, so the project's list grouped by status has more than one
  // sticky group header (the verifier on #195: with every task in one status, the grouped list was
  // never really swept).
  const { data: statuses } = (await call(cookie, "/api/v1/statuses")) as {
    data: { id: string; category: string }[];
  };
  const open = statuses.filter(
    (status) => status.category !== "DONE" && status.category !== "CANCELED",
  );
  if (open.length < 2) {
    throw new Error(`the seed needs two open statuses, found ${open.length}`);
  }
  // NOTE: the clock is not pinned (the spawned server reads the real one), so each page's ready
  // text survives a midnight in São Paulo between the seed and the visit: Today shows the overdue
  // too, so "Today A" stays on /minhas/hoje; "Upcoming A" (+2) is still within 7 days; "Overdue A"
  // stays overdue; the project pages list every task (Codex r11 on #195).
  const tasks: [string, string | null][] = [
    ["Overdue A", day(-3)],
    ["Overdue B", day(-1)],
    ["Today A", day(0)],
    ["Upcoming A", day(2)],
    ["Upcoming B", day(5)],
    ["Undated A", null],
  ];
  let taskId = "";
  for (const [index, [title, due]] of tasks.entries()) {
    const task = await post(cookie, "/api/v1/tasks", {
      title,
      projectId: project.id,
      statusId: open[index % open.length]?.id,
      assigneeIds: [me.user.id],
      ...(due ? { dueAt: due } : {}),
    });
    if (title === "Today A") taskId = task.id;
  }
  // NOTE: something finished, for the person page's completed list (fazer-ai/projects#248).
  const done = await post(cookie, "/api/v1/tasks", {
    title: "Done A",
    projectId: project.id,
    assigneeIds: [me.user.id],
  });
  await post(cookie, `/api/v1/tasks/${done.id}/complete`, {});
  const view = (await call(cookie, "/api/v1/saved-views", {
    name: "Layout view",
    filter: TODAY_FILTER,
  })) as { slug: string };
  const client = (await call(cookie, "/api/mcp/oauth/register", {
    client_name: "Layout client",
    redirect_uris: ["http://127.0.0.1:7777/callback"],
  })) as { client_id: string };
  const challenge = createHash("sha256")
    .update(randomBytes(32).toString("base64url"))
    .digest("base64url");
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "http://127.0.0.1:7777/callback",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "layout",
  });
  return {
    projectId: project.id,
    taskId,
    viewSlug: view.slug,
    consentUrl: `/api/mcp/oauth/authorize?${query}`,
  };
}

// NOTE: what opens on a click and has a page's worth of layout of its own (fazer-ai/projects#198):
// the task panel over a view, the mobile drawer, and the toolbar's search and Display menu, on the
// row of #194. Modals are left out on purpose (Radix portals holding plain forms; the bug class has
// not shown up in one); see the issue.
interface Interaction {
  name: string;
  path: string;
  ready: string;
  widths?: number[];
  open: (page: Page) => Promise<unknown>;
  // NOTE: what must be on screen once it opened, so a click that did nothing fails instead of
  // sweeping the page it started on.
  opened: string;
  // NOTE: it opens the task panel, which is waited on until it loaded (`taskPanelLoaded`).
  panel?: boolean;
}

const INTERACTIONS: Interaction[] = [
  {
    name: "the task panel over My tasks",
    path: "/minhas",
    ready: "Today A",
    open: (page) =>
      page
        .locator("main")
        .getByRole("link", { name: "Today A" })
        .first()
        .click(),
    // NOTE: an action only a loaded task has: the dialog alone also opens on "Task not found"
    // (Codex r3 on #199).
    opened: '[role="dialog"]:has-text("Move to")',
    panel: true,
  },
  {
    name: "the mobile sidebar drawer",
    path: "/minhas",
    ready: "Overdue A",
    widths: [390],
    open: (page) => page.getByRole("button", { name: "Open menu" }).click(),
    opened: '[role="dialog"]',
  },
  {
    name: "the toolbar's search",
    path: "/minhas",
    ready: "Overdue A",
    open: (page) =>
      page
        .locator("main")
        .getByRole("button", { name: "Filter this list" })
        .click(),
    opened: 'main input[aria-label="Filter this list"]',
  },
  {
    name: "the toolbar's Display menu",
    path: "/minhas",
    ready: "Overdue A",
    open: (page) =>
      page.locator("main").getByRole("button", { name: "Display" }).click(),
    opened: '[role="dialog"][aria-label="Display"]',
  },
];

// NOTE: Google Identity Services, stubbed: the signed-out screens load the real SDK (tests/setup.ts
// sets a GOOGLE_CLIENT_ID), and a slow or blocked request would either time the sweep out or let it
// pass with no sign-in button at all. The stub renders a button of the real one's height into the
// container, so the screen keeps its layout, and every other request off the app's origin is
// refused (Codex r4 on #199).
export const GSI_STUB_LABEL = "Google sign-in (stub)";
const GSI_STUB = `window.google = { accounts: { id: {
  initialize() {}, prompt() {}, disableAutoSelect() {}, cancel() {},
  renderButton(parent, options) {
    const button = document.createElement("div");
    button.setAttribute("role", "button");
    button.textContent = ${JSON.stringify(GSI_STUB_LABEL)};
    button.style.cssText = "height:40px;display:flex;align-items:center;justify-content:center;border:1px solid #888;border-radius:4px;width:" + (options.width || 320) + "px";
    parent.appendChild(button);
  },
} } };`;

// NOTE: each page with the text that proves its data rendered, not just its heading: a page whose
// request failed still has its heading, with an error card where the board would be, and sweeping
// that would pass without ever reaching the sticky headers (Codex r1 on #195). It is read in `main`
// or an open dialog, never in the sidebar, which names "Inbox" on every page; a signed-out page has
// no app shell, so its text is read anywhere.
async function sweep(
  base: string,
  cookieValue: string | null,
  visits: LayoutVisit[],
  interactions: Interaction[],
): Promise<string[]> {
  const found: string[] = [];
  const check = async (page: Page, label: string, scope: string) => {
    await page.waitForLoadState("networkidle");
    // NOTE: a layer that is still fading in sits at an opacity near 0, and its controls would be
    // skipped as invisible; the check reads the settled screen (fazer-ai/projects#198).
    await page.waitForFunction(() =>
      document
        .getAnimations()
        .every((animation) => animation.playState !== "running"),
    );
    const errors = await page
      .locator(scope)
      .getByRole("button", { name: /retry/i })
      .count();
    if (errors > 0) {
      found.push(`${label}: shows a load error`);
      return;
    }
    for (const hit of await occlusions(page)) found.push(`${label}: ${hit}`);
  };
  for (const theme of THEMES) {
    const context = await browser.newContext({
      viewport: { width: WIDTHS[0] ?? 390, height: 860 },
    });
    if (cookieValue) {
      await context.addCookies([
        { name: "projects_auth_token", value: cookieValue, url: base },
      ]);
    }
    await context.route(
      (url) => url.origin !== new URL(base).origin,
      (route) => route.abort(),
    );
    await context.route("https://accounts.google.com/gsi/client", (route) =>
      route.fulfill({ contentType: "text/javascript", body: GSI_STUB }),
    );
    await context.addInitScript((value) => {
      localStorage.setItem("@app:theme", value);
    }, theme);
    const page = await context.newPage();
    try {
      for (const visit of visits) {
        const scope = !cookieValue
          ? "body"
          : {
              body: "body",
              dialog: '[role="dialog"]',
              default: 'main, [role="dialog"]',
            }[visit.scope ?? "default"];
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 860 });
          await page.goto(`${base}${visit.path}`);
          if (visit.scope === "dialog") await taskPanelLoaded(page);
          // NOTE: the visible match: a section that draws a phone list and a desktop table of the
          // same rows (the Admin's agents, #703) has its first match hidden at one of the widths.
          await page
            .locator(scope)
            .getByText(visit.ready)
            .filter({ visible: true })
            .first()
            .waitFor({ timeout: 15_000 });
          await check(page, `${visit.path} @${width}px ${theme}`, scope);
        }
      }
      for (const step of interactions) {
        for (const width of step.widths ?? WIDTHS) {
          await page.setViewportSize({ width, height: 860 });
          await page.goto(`${base}${step.path}`);
          await page
            .locator("main")
            .getByText(step.ready)
            .first()
            .waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          await step.open(page);
          if (step.panel) await taskPanelLoaded(page);
          await page.locator(step.opened).first().waitFor({ timeout: 15_000 });
          await check(page, `${step.name} @${width}px ${theme}`, "body");
        }
      }
    } finally {
      await context.close();
    }
  }
  return found;
}

// NOTE: fazer-ai/projects#260, Codex r11 on #262. A task under review names a person on its row
// ("with <name> for 3 days") and in its panel, and a name goes up to 200 characters. Whatever
// shows it has to hold it in the room there is: here, the name is 200 characters with nowhere to
// break, and every mark and the panel's review section must stay inside their row, their card
// and the screen, with the rest of the row's strip still whole.
const REVIEW_LONG_NAME = "Maximilianoalexandrino".repeat(10).slice(0, 200);
const REVIEW_LABEL = "Layout review";
const dropReviewLabel = () =>
  prisma.label.deleteMany({ where: { title: REVIEW_LABEL } });
const REVIEW_WIDTHS = [1440, 390];
// NOTE: and the widths between, on the project's list: where the line gets tight the mark gives
// way before the row folds anything, and it must keep a few letters of the name when it does.
const REVIEW_SWEEP = [1400, 1200, 1040, 900, 800, 768, 680, 600, 480, 375];

interface ReviewReading {
  marks: number;
  // NOTE: marks drawn whole over as many lines as they need, a Kanban card's.
  wrapped: number;
  // NOTE: marks on the board itself, out of the list of what waits on my review, whose rows are a
  // list's above any layout (fazer-ai/projects#397).
  onBoard: number;
  sections: number;
  problems: string[];
}

function readReviewMarks(): ReviewReading {
  const problems: string[] = [];
  const name = (element: Element) =>
    `<${element.tagName.toLowerCase()}> "${(element.textContent ?? "").trim().slice(0, 30)}"`;
  // NOTE: inside every ancestor that clips sideways (a row's strip, a card, a list), and the
  // screen. A scroller is not a clip: what is past its edge is reached by scrolling.
  const held = (element: Element, what: string) => {
    const box = element.getBoundingClientRect();
    if (box.width <= 1 || box.height <= 1) return;
    let scrolled = false;
    for (let up = element.parentElement; up; up = up.parentElement) {
      const flow = getComputedStyle(up).overflowX;
      if (flow === "auto" || flow === "scroll") scrolled = true;
    }
    if (!scrolled && (box.right > innerWidth + 0.5 || box.left < -0.5)) {
      problems.push(`${what} runs past the screen`);
    }
    for (
      let parent = element.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      const clip = getComputedStyle(parent).overflowX;
      if (clip !== "hidden" && clip !== "clip") continue;
      const around = parent.getBoundingClientRect();
      if (box.right > around.right + 0.5 || box.left < around.left - 0.5) {
        problems.push(`${what} is cut by ${name(parent)}`);
        return;
      }
    }
  };
  const marks = [...document.querySelectorAll<HTMLElement>("[data-review]")];
  for (const mark of marks) {
    held(mark, "the mark");
    // NOTE: the verifier on #380 (s2, s8): on a Kanban card the chip wraps between its pieces, the
    // words before the name, the name and the wait, and shows each whole on its line; only the name
    // may be cut, on one line, when it is longer than the card is wide. So an everyday name reads in
    // full, a 200 character one takes a single line, and the chip is three lines at most.
    if (mark.hasAttribute("data-review-wrap")) {
      const lead = mark.querySelector<HTMLElement>("[data-review-lead]");
      const who = mark.querySelector<HTMLElement>("[data-review-who]");
      const wait = mark.querySelector<HTMLElement>("[data-review-wait]");
      const cut = (piece: HTMLElement) =>
        piece.scrollWidth > piece.clientWidth + 0.5;
      for (const [piece, what] of [
        [lead, "the words before the name"],
        [wait, "the wait"],
      ] as const) {
        if (piece && cut(piece)) {
          problems.push(
            `the card's mark cuts ${what}: ${piece.scrollWidth}px in ${piece.clientWidth}px`,
          );
        }
      }
      const line = Number.parseFloat(getComputedStyle(mark).lineHeight);
      if (who) {
        if (who.getBoundingClientRect().height > line * 1.5) {
          problems.push(
            `the card's mark draws the name over ${Math.round(who.getBoundingClientRect().height / line)} lines`,
          );
        }
        // NOTE: cut only when it has a line of its own to be cut on.
        const row = who.parentElement?.clientWidth ?? 0;
        if (cut(who) && who.clientWidth < row - 0.5) {
          problems.push(
            `the card's mark cuts the name to ${who.clientWidth}px with ${row}px on its line`,
          );
        }
      }
      const style = getComputedStyle(mark);
      const inside =
        mark.clientHeight -
        Number.parseFloat(style.paddingTop) -
        Number.parseFloat(style.paddingBottom);
      if (inside > line * 3 + 0.5) {
        problems.push(
          `the card's mark is ${Math.round(inside / line)} lines tall`,
        );
      }
      // NOTE: with nothing cut, what it shows is its whole sentence.
      const pieces = [lead, who, wait].filter(
        (piece): piece is HTMLElement => piece !== null,
      );
      const shown = pieces
        .map((piece) => (piece.textContent ?? "").trim())
        .join(" ");
      const said = (mark.getAttribute("aria-label") ?? "").replace(/\s+/g, " ");
      if (!pieces.some(cut) && !said.startsWith(`${shown}, `)) {
        problems.push(
          `the card's mark shows "${shown.slice(0, 40)}…", not its whole sentence`,
        );
      }
    }
    // NOTE: and inside its own row or card, whatever scrolls around it.
    const row = mark.closest("li");
    if (row) {
      const box = mark.getBoundingClientRect();
      const around = row.getBoundingClientRect();
      if (box.right > around.right + 0.5 || box.left < around.left - 0.5) {
        problems.push("the mark runs past its row");
      }
    }
    const meta = mark.closest<HTMLElement>("[data-row-meta]");
    if (!meta) continue;
    if (meta.scrollWidth > meta.clientWidth + 0.5) {
      problems.push(
        `the strip holds ${meta.scrollWidth}px in ${meta.clientWidth}px`,
      );
    }
    for (const piece of meta.children)
      held(piece, `${name(piece)} of the strip`);
    // NOTE: the verifier's finding on #262 (1440px, a 200 character name): the strip took the
    // whole line for a mark it then drew a fraction of, so the title was squeezed to its floor,
    // the strip's content sat at its left and a gap opened before the avatar. Where title and
    // strip share a line, the strip holds no more than it draws (its last piece ends where it
    // ends), and the title is cut short only when the line really has no more room for it.
    const line = mark.closest<HTMLElement>("li");
    const title = line?.querySelector<HTMLElement>('a[href^="/t/"]');
    if (!line || !title) continue;
    const sharedLine =
      getComputedStyle(meta).flexWrap === "nowrap" &&
      Math.abs(
        title.getBoundingClientRect().top - meta.getBoundingClientRect().top,
      ) < title.getBoundingClientRect().height;
    const pieces = [...meta.children]
      .map((piece) => piece.getBoundingClientRect())
      .filter((box) => box.width > 1 && box.height > 1);
    // NOTE: the mark keeps to its own width (72 steps of the spacing scale: it says "Em aprovação"
    // before the name since the verifier on fazer-ai/projects#277) however long the
    // name, and what it shows of the name never shrinks to nothing.
    const step =
      Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          "--spacing",
        ),
      ) *
      Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const wide = mark.getBoundingClientRect().width;
    if (wide > 72 * step + 0.5) {
      problems.push(`the mark is ${Math.round(wide)}px wide`);
    }
    const wrapped = mark.hasAttribute("data-review-wrap");
    const who = wrapped
      ? null
      : mark.querySelector<HTMLElement>("[data-review-who]");
    if (who && who.getBoundingClientRect().width < 24) {
      problems.push(
        `the mark shows ${Math.round(who.getBoundingClientRect().width)}px of who it is with`,
      );
    }
    // NOTE: the order the mark gives way in (the verifier on #327, Codex r2 on #380): the words
    // before the name first, down to nothing; then the name, down to 5ch; the wait last. So while
    // the name is cut, the words show nothing, and while the name is above its floor, the wait is
    // whole.
    const lead = mark.querySelector<HTMLElement>("[data-review-lead]");
    const wait = mark.querySelector<HTMLElement>("[data-review-wait]");
    if (who && lead && wait) {
      const cutShort = (piece: HTMLElement) =>
        piece.scrollWidth > piece.clientWidth + 0.5;
      // NOTE: 5ch in the name's own font, measured.
      const probe = document.createElement("span");
      probe.style.cssText = "position:absolute;visibility:hidden;width:5ch";
      who.append(probe);
      const floor = probe.getBoundingClientRect().width;
      probe.remove();
      // NOTE: the name keeps its 5ch whatever the density: the chip's floor is the icon, the gap and
      // the padding in spacing steps plus 5ch, and it clips, so a floor that falls short of that
      // hides the end of the name behind the chip's edge (Codex r5 on #380).
      if (cutShort(who) && who.clientWidth < floor - 0.5) {
        problems.push(
          `the mark shows ${who.clientWidth}px of the name, under its ${floor.toFixed(1)}px floor`,
        );
      }
      const inner =
        mark.getBoundingClientRect().right -
        Number.parseFloat(getComputedStyle(mark).paddingRight);
      if (who.getBoundingClientRect().right > inner + 0.5) {
        problems.push(
          `the chip clips the name: it ends ${(who.getBoundingClientRect().right - inner).toFixed(1)}px past the chip's padding`,
        );
      }
      if (cutShort(who) && lead.clientWidth > 0.5) {
        problems.push(
          `the mark cuts the name and still shows ${lead.clientWidth}px of the words before it`,
        );
      }
      if (cutShort(wait) && who.clientWidth > floor + 1) {
        problems.push(
          `the mark cuts the wait to ${wait.clientWidth}px of ${wait.scrollWidth}px while the name has ${who.clientWidth}px`,
        );
      }
    }
    const drawn = Math.max(...pieces.map((box) => box.right));
    const spare = meta.getBoundingClientRect().right - drawn;
    const cut = title.scrollWidth > title.clientWidth + 0.5;
    if (sharedLine && spare > 1.5) {
      problems.push(
        `the strip keeps ${Math.round(spare)}px it does not draw on, to the right of its content`,
      );
    }
    if (sharedLine && cut && spare > 1.5) {
      problems.push(
        `the title is cut to ${title.clientWidth}px of ${title.scrollWidth}px with ${Math.round(spare)}px to spare`,
      );
    }
    if (!sharedLine && title.clientWidth < line.clientWidth * 0.4) {
      problems.push(
        `the title has ${title.clientWidth}px of a ${line.clientWidth}px row to itself`,
      );
    }
  }
  const sections = [
    ...document.querySelectorAll<HTMLElement>("[data-review-section]"),
  ];
  for (const section of sections) {
    held(section, "the panel's review section");
    if (section.scrollWidth > section.clientWidth + 0.5) {
      problems.push(
        `the review section holds ${section.scrollWidth}px in ${section.clientWidth}px`,
      );
    }
    const around = section.getBoundingClientRect();
    for (const person of section.querySelectorAll("[data-person-card]")) {
      const box = person.getBoundingClientRect();
      if (box.right > around.right + 0.5 || box.left < around.left - 0.5) {
        problems.push(`${name(person)} runs past the review section`);
      }
    }
  }
  if (document.documentElement.scrollWidth > innerWidth + 0.5) {
    problems.push("the page scrolls sideways");
  }
  return {
    marks: marks.length,
    wrapped: marks.filter((mark) => mark.hasAttribute("data-review-wrap"))
      .length,
    onBoard: marks.filter((mark) => !mark.closest("[data-review-queue]"))
      .length,
    sections: sections.length,
    problems,
  };
}

// NOTE: Codex r5 on #380. A row crowded enough to hold a list chip at its floor, made on purpose:
// the strip of every row is narrowed to nothing, so each line chip sits at its minimum width. There
// the name must still show its 5ch, whole inside the chip's padding, in either density. Run last on
// a page, since it leaves the strips narrowed.
function squeezedMarks(): string[] {
  const problems: string[] = [];
  for (const meta of document.querySelectorAll<HTMLElement>(
    "[data-row-meta]",
  )) {
    meta.style.width = "0px";
    meta.style.maxWidth = "0px";
  }
  for (const mark of document.querySelectorAll<HTMLElement>(
    "[data-review]:not([data-review-wrap])",
  )) {
    const who = mark.querySelector<HTMLElement>("[data-review-who]");
    if (!who) continue;
    const probe = document.createElement("span");
    probe.style.cssText = "position:absolute;visibility:hidden;width:5ch";
    who.append(probe);
    const floor = probe.getBoundingClientRect().width;
    probe.remove();
    const inner =
      mark.getBoundingClientRect().right -
      Number.parseFloat(getComputedStyle(mark).paddingRight);
    const shown =
      Math.min(who.getBoundingClientRect().right, inner) -
      who.getBoundingClientRect().left;
    if (shown < floor - 0.5) {
      problems.push(
        `a squeezed chip (${mark.getBoundingClientRect().width.toFixed(1)}px) shows ${shown.toFixed(1)}px of the name, under its ${floor.toFixed(1)}px floor`,
      );
    }
  }
  return problems;
}

// NOTE: fazer-ai/projects#275. Radix's toast root, read by attribute: the root has no role of its
// own to query by.
const TOAST = "li[data-swipe-direction]";
const TOAST_WIDTHS = [1440, 390];

interface ToastPointerHit {
  type: string;
  inToast: boolean;
  on: string;
}

// NOTE: every pointerdown, pointerup and click of the document, with whether a toast was its
// target: what a press on a toast must never reach is whatever is under it.
function recordToastPointer(): void {
  const w = window as unknown as { __toastPointer: ToastPointerHit[] };
  w.__toastPointer = [];
  for (const type of ["pointerdown", "pointerup", "click"]) {
    window.addEventListener(
      type,
      (event) => {
        const target = event.target as Element | null;
        const toast = target?.closest?.("li[data-swipe-direction]");
        const name =
          target?.getAttribute?.("aria-label") ??
          target?.textContent?.trim().slice(0, 40) ??
          "";
        const where = target?.closest?.('[role="dialog"]')
          ? " in a dialog"
          : "";
        w.__toastPointer.push({
          type,
          inToast: !!toast,
          on: `<${target?.tagName?.toLowerCase() ?? "?"}> "${name}"${where}`,
        });
      },
      true,
    );
  }
}

// NOTE: stops the timer of the next toast as it shows, the way Radix stops it when the window loses
// focus (#316): when it closes is not what the clicks here are about. In the page and not after the
// test saw the toast: an Undo toast lives 10 s, and on a stalled runner it was gone before the first
// look, which then waited its whole 30 s (fazer-ai/projects#669). Radix listens to the blur only
// while a toast is up, so it is sent on every frame until the pause it answers with.
function holdNextToast(): void {
  let held = false;
  document.addEventListener(
    "toast.viewportPause",
    () => {
      held = true;
    },
    { capture: true, once: true },
  );
  const hold = () => {
    if (held) return;
    if (document.querySelector("li[data-swipe-direction]")) {
      window.dispatchEvent(new Event("blur"));
    }
    requestAnimationFrame(hold);
  };
  requestAnimationFrame(hold);
}

function clearToastPointer(): void {
  (window as unknown as { __toastPointer: ToastPointerHit[] }).__toastPointer =
    [];
}

function readToastPointer(): ToastPointerHit[] {
  return (window as unknown as { __toastPointer: ToastPointerHit[] })
    .__toastPointer;
}

// NOTE: two servers, because which signed-out screen exists is decided at boot. The users table is
// emptied before this file's hooks run, so the first server boots with nobody in it and stays in
// first-run setup (only /setup renders signed out); the second boots once a test created a person,
// so /login renders and /setup redirects to it. The table is emptied before every test too, so each
// test seeds its own person and data. Each interaction is its own test, so a green run names them.
// NOTE: the modal tests below run in WebKit too when Playwright's WebKit is installed. It is not
// in CI's image, where they run in Chromium only.
const MODAL_ENGINES = [
  { name: "chromium", installed: true, launch: () => owns(chromium.launch()) },
  {
    name: "webkit",
    installed: existsSync(webkit.executablePath()),
    launch: () => owns(webkit.launch()),
  },
];
const MODAL_VIEWPORT = 860;

type ModalFrame = { top: number; bottom: number };
type ModalChange = { append: number } | { removeAll: true };

async function openAgentModal(
  context: BrowserContext,
  origin: string,
): Promise<Page> {
  const page = await context.newPage();
  // NOTE: fazer-ai/projects#649. Straight to organization 1's address: the one with no slug is moved
  // there by a full navigation, which would drop the error watch installed on this page.
  await page.goto(`${origin}/org/settings/agents`);
  await page
    .getByRole("button", { name: "New agent" })
    .click({ timeout: 15_000 });
  await page.getByRole("dialog").waitFor({ timeout: 10_000 });
  // NOTE: past the entry zoom, whose scale would read as a change of both edges.
  await page.waitForTimeout(500);
  return page;
}

// NOTE: Chromium and WebKit report "ResizeObserver loop completed with undelivered notifications"
// as an `error` event on the window, which Playwright's `pageerror` does not always surface.
function watchModalErrors(page: Page): () => Promise<string[]> {
  const seen: string[] = [];
  page.on("pageerror", (error) => seen.push(`pageerror: ${error.message}`));
  const installed = page.evaluate(() => {
    const w = window as unknown as { __modalErrors: string[] };
    w.__modalErrors = [];
    window.addEventListener("error", (event) => {
      w.__modalErrors.push(`error event: ${event.message}`);
    });
  });
  return async () => {
    await installed;
    const inPage = await page.evaluate(
      () => (window as unknown as { __modalErrors: string[] }).__modalErrors,
    );
    return [...seen, ...inPage];
  };
}

// Records the dialog's top edge and its distance to the bottom of the viewport on every painted
// frame, makes the change after two frames, and returns the frames from the last one painted before
// the change to the one where it settled.
async function framesAround(
  page: Page,
  change: ModalChange,
): Promise<ModalFrame[]> {
  await page.evaluate((change) => {
    const w = window as unknown as {
      __modalFrames: { top: number; bottom: number }[];
      __modalStop: () => void;
    };
    w.__modalFrames = [];
    let painted = 0;
    let running = true;
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      const dialog = document.querySelector<HTMLElement>("[role='dialog']");
      if (!dialog || !running) return;
      const rect = dialog.getBoundingClientRect();
      w.__modalFrames.push({
        top: Math.round(rect.top * 10) / 10,
        bottom: Math.round(rect.bottom * 10) / 10,
      });
      painted += 1;
      if (painted !== 2) return;
      const body = dialog.querySelector("[data-modal-body]");
      if ("append" in change) {
        const block = document.createElement("div");
        block.style.height = `${change.append}px`;
        block.style.flexShrink = "0";
        block.dataset.block = "";
        body?.appendChild(block);
      } else {
        for (const block of dialog.querySelectorAll("[data-block]")) {
          block.remove();
        }
      }
    };
    const tick = () => {
      if (!running) return;
      channel.port2.postMessage(0);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    w.__modalStop = () => {
      running = false;
    };
  }, change);
  await page.waitForTimeout(700);
  const frames = (await page.evaluate(() => {
    const w = window as unknown as {
      __modalFrames: ModalFrame[];
      __modalStop: () => void;
    };
    w.__modalStop();
    return w.__modalFrames;
  })) as ModalFrame[];
  // NOTE: from the last frame before the change; identical trailing frames are the settled one.
  const settled = frames.slice(1);
  while (
    settled.length > 1 &&
    settled.at(-1)?.top === settled.at(-2)?.top &&
    settled.at(-1)?.bottom === settled.at(-2)?.bottom
  ) {
    settled.pop();
  }
  return settled;
}

function describeFrames(frames: ModalFrame[]): string {
  return frames
    .map(
      (frame) =>
        `${frame.top}/${Math.round((MODAL_VIEWPORT - frame.bottom) * 10) / 10}`,
    )
    .join(" -> ");
}

type ModalRecording = {
  frames: {
    t: number;
    read: number;
    top: number;
    height: number;
    gone: boolean;
  }[];
  events: { t: number; type: string }[];
  running: boolean;
};

// Records, on every painted frame, the dialog's layout top and height (computed, so the exit zoom
// does not scale them), and the time of every pointer, click and key event, until the dialog is gone
// or the recording is stopped. A frame is timed when its requestAnimationFrame runs, before it is
// painted, and read when the message posted from there arrives, after: a frame timed before an
// event was decided before it, even when the event is handled before the message arrives. What the
// event changed can already be in what such a frame reads, on a slow machine: `read` says when that
// was.
async function startModalRecording(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __rec: ModalRecording };
    const rec: ModalRecording = { frames: [], events: [], running: true };
    w.__rec = rec;
    for (const type of [
      "pointerdown",
      "pointerup",
      "pointercancel",
      "click",
      "keydown",
    ]) {
      document.addEventListener(
        type,
        () => rec.events.push({ t: performance.now(), type }),
        true,
      );
    }
    const channel = new MessageChannel();
    channel.port1.onmessage = (message: MessageEvent<number>) => {
      if (!rec.running) return;
      const dialog = document.querySelector<HTMLElement>("[role='dialog']");
      const t = message.data;
      const read = performance.now();
      if (!dialog) {
        rec.frames.push({ t, read, top: 0, height: 0, gone: true });
        rec.running = false;
        return;
      }
      const style = getComputedStyle(dialog);
      rec.frames.push({
        t,
        read,
        top: Math.round(Number.parseFloat(style.top) * 10) / 10,
        height: Math.round(Number.parseFloat(style.height) * 10) / 10,
        gone: false,
      });
      requestAnimationFrame(() => channel.port2.postMessage(performance.now()));
    };
    requestAnimationFrame(() => channel.port2.postMessage(performance.now()));
  });
}

async function stopModalRecording(page: Page): Promise<ModalRecording> {
  return (await page.evaluate(() => {
    const rec = (window as unknown as { __rec: ModalRecording }).__rec;
    rec.running = false;
    return rec;
  })) as ModalRecording;
}

async function modalGaps(page: Page): Promise<{ top: number; bottom: number }> {
  return page.evaluate(() => {
    const rect = (
      document.querySelector("[role='dialog']") as HTMLElement
    ).getBoundingClientRect();
    return {
      top: Math.round(rect.top * 10) / 10,
      bottom: Math.round((window.innerHeight - rect.bottom) * 10) / 10,
    };
  });
}

// What makes a change of height a slide to the center: each edge moves in one direction only, at
// least two frames are painted between the start and the end, and the dialog ends with the same gap
// above and below.
function slideProblems(
  label: string,
  frames: ModalFrame[],
  tolerance: number,
): string[] {
  const first = frames[0];
  const last = frames.at(-1);
  if (!first || !last || frames.length < 2) {
    return [`${label}: nothing moved (${describeFrames(frames)})`];
  }
  const problems: string[] = [];
  const direction = (a: number, b: number) => Math.sign(b - a);
  for (const edge of ["top", "bottom"] as const) {
    const way = direction(first[edge], last[edge]);
    for (let i = 1; i < frames.length; i++) {
      const step = (frames[i]?.[edge] ?? 0) - (frames[i - 1]?.[edge] ?? 0);
      if (Math.abs(step) > 0.15 && Math.sign(step) !== way) {
        problems.push(
          `${label}: the ${edge} edge turned back at frame ${i} (${describeFrames(frames)})`,
        );
        break;
      }
    }
  }
  const between = frames.filter(
    (frame) =>
      Math.min(first.top, last.top) + 0.5 < frame.top &&
      frame.top < Math.max(first.top, last.top) - 0.5,
  );
  if (between.length < 2) {
    problems.push(
      `${label}: the top edge jumped instead of sliding (${describeFrames(frames)})`,
    );
  }
  const gapAbove = last.top;
  const gapBelow = MODAL_VIEWPORT - last.bottom;
  if (Math.abs(gapAbove - gapBelow) > tolerance) {
    problems.push(
      `${label}: ended ${gapAbove}px from the top and ${gapBelow}px from the bottom`,
    );
  }
  return problems;
}

// NOTE: fazer-ai/projects#1112, the cases of the Admin's and Settings' sections below: the path,
// the window, the language, the density, and what the screen shows: the column of sections beside
// the content ("rail"), the list of sections at the root ("index") or a section alone under its way
// back ("detail"). The breakpoint is 48rem of the screen's own area, so the app's sidebar (open from
// 768 px) takes its share: 820 px with it open is narrow.
const ADMIN_SECTION_COUNT = [
  "users",
  "organizations",
  "agents",
  // NOTE: fazer-ai/projects#1019. The sweep's server runs with BUG_REPORTS_ENABLED on (#654), so the
  // reported problems and their destinations are sections too.
  "bug-reports",
  "bug-report-destinations",
  "mcp-clients",
  "limits",
  "deletions",
].length;
type SectionsCase = readonly [
  path: string,
  width: number,
  height: number,
  language: "pt-BR" | "en",
  density: "compact" | "comfortable",
  shows: "rail" | "index" | "detail",
];
const SECTIONS_CASES: readonly SectionsCase[] = [
  // NOTE: the issue's windows: a wide desktop and a laptop, both with the sidebar open, show the
  // column; a tablet in portrait with the sidebar open and a phone are narrow.
  ["/org/admin/users", 1920, 1080, "pt-BR", "comfortable", "rail"],
  ["/org/admin/users", 1366, 768, "pt-BR", "compact", "rail"],
  ["/org/admin/users", 1366, 768, "pt-BR", "comfortable", "rail"],
  ["/org/admin", 820, 1180, "pt-BR", "compact", "index"],
  ["/org/admin/users", 820, 1180, "pt-BR", "compact", "detail"],
  ["/org/admin", 390, 844, "pt-BR", "comfortable", "index"],
  ["/org/admin", 390, 844, "en", "compact", "index"],
  ["/org/admin/users", 390, 844, "pt-BR", "comfortable", "detail"],
  ["/org/admin/bug-reports/destinations", 390, 844, "en", "compact", "detail"],
  ["/org/admin", 320, 844, "pt-BR", "comfortable", "index"],
  // NOTE: the agents', deletions', MCP clients' and limits' content beside the column at a laptop,
  // where each card is narrower than its window suggests: nothing runs out of its box (Codex r4,
  // r10, r19 on #986).
  ["/org/admin/agents", 1366, 768, "pt-BR", "compact", "rail"],
  ["/org/admin/deletions", 1366, 768, "pt-BR", "compact", "rail"],
  ["/org/admin/mcp-clients", 1366, 768, "pt-BR", "compact", "rail"],
  ["/org/admin/limits", 1366, 768, "pt-BR", "comfortable", "rail"],
  ["/org/settings/profile", 1920, 1080, "pt-BR", "comfortable", "rail"],
  ["/org/settings/agents", 1366, 768, "pt-BR", "compact", "rail"],
  ["/org/settings", 820, 1180, "pt-BR", "compact", "index"],
  ["/org/settings", 390, 844, "pt-BR", "comfortable", "index"],
  ["/org/settings", 390, 844, "en", "compact", "index"],
  ["/org/settings/security", 390, 844, "pt-BR", "comfortable", "detail"],
  ["/org/settings", 320, 844, "pt-BR", "comfortable", "index"],
];
const SETTINGS_SECTION_COUNT = 10;

describeIntegration("no control is painted over on the app's pages", () => {
  let firstRun = "";
  beforeAll(async () => {
    if (browserInstalled) firstRun = await bootServer();
  });
  afterAll(() => {
    for (const child of servers) child.kill();
  });

  const visits = (seeded: LayoutSeed) =>
    Object.values(LAYOUT_ROUTES).flatMap((entry) =>
      "visit" in entry ? entry.visit(seeded) : [],
    );

  // NOTE: the modal tests below need a signed-in person and nothing else.
  async function modalSession(): Promise<string> {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
      role: "ADMIN",
    });
    if (!origin) origin = await bootServer();
    const cookie = await sessionCookieFor(ana);
    return cookie.slice(cookie.indexOf("=") + 1);
  }

  async function seeded() {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
      role: "ADMIN",
    });
    if (!origin) origin = await bootServer();
    const cookie = await sessionCookieFor(ana);
    return {
      cookie,
      cookieValue: cookie.slice(cookie.indexOf("=") + 1),
      all: visits(await seed(cookie)),
    };
  }

  // NOTE: fazer-ai/projects#1343. The inline empty state puts its title's first line on the center of
  // the icon's circle: with one line, with a description, and with a title that wraps, in both
  // densities. In the sharing modal its glyph also stands under the search field's.
  test.skipIf(!browserInstalled)(
    "the inline empty state centers its title's first line on its icon, in both densities",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const { consentUrl, projectId } = await seed(cookie);
      // NOTE: every person is born with an agent, and the consent screen's empty state is for one
      // whose agents are all deactivated.
      await prisma.user.updateMany({
        where: { kind: "AGENT", ownerId: ana.id },
        data: { deactivatedAt: new Date() },
      });
      const read = (page: Page, title: string) =>
        page
          .locator("p", { hasText: title })
          .first()
          .evaluate((el) => {
            const circle = el.parentElement?.previousElementSibling;
            const glyph = circle?.querySelector("svg");
            if (!circle || !glyph) throw new Error("no icon beside the title");
            const middle = (box?: DOMRect) =>
              box ? box.top + box.height / 2 : Number.NaN;
            const lines = () => {
              const range = document.createRange();
              range.selectNodeContents(el);
              return [...range.getClientRects()];
            };
            const off = () =>
              Math.abs(
                middle(lines()[0]) - middle(circle.getBoundingClientRect()),
              );
            const asIs = off();
            const text = el.textContent;
            el.textContent = `${text} `.repeat(12);
            const wrapped = { lines: lines().length, off: off() };
            el.textContent = text;
            return { asIs, wrapped, left: glyph.getBoundingClientRect().left };
          });
      const found: string[] = [];
      for (const density of ["compact", "comfortable"] as const) {
        const context = await browser.newContext({
          viewport: { width: 1280, height: 860 },
        });
        await context.addCookies([
          {
            name: "projects_auth_token",
            value: cookie.slice(cookie.indexOf("=") + 1),
            url: origin,
          },
        ]);
        // NOTE: before the first page, and not on one opened for it: the app reloads an address with
        // no organization into the one that has it, and that navigation cancels the next.
        await context.addInitScript((value) => {
          localStorage.setItem("@app:density", value);
        }, density);
        const page = await context.newPage();
        const settled = trackRequests(page);
        try {
          await page.goto(`${origin}${consentUrl}`);
          await page.getByText("Create one to connect this app.").waitFor();
          const consent = await read(page, "You have no active agent");

          await page.goto(`${origin}/p/${projectId}`);
          await page.waitForLoadState("networkidle");
          await page
            .getByRole("button", { name: "Actions for Layout" })
            .first()
            .click();
          await page
            .getByRole("menuitem", { name: "Privacy and members" })
            .click();
          await page.getByRole("switch", { name: /Private project/ }).click();
          const field = page.getByRole("searchbox", { name: /Add someone/ });
          await field.fill("nobody-has-this-name");
          await page.getByText("Nobody else matches this search").waitFor();
          const sharing = await read(page, "Nobody else matches this search");
          const lens = await field.evaluate(
            (el) =>
              el.previousElementSibling?.getBoundingClientRect().left ??
              Number.NaN,
          );

          for (const [name, at] of Object.entries({ consent, sharing })) {
            if (!(at.asIs <= 0.5)) {
              found.push(`${density} ${name}: ${at.asIs.toFixed(2)}px off`);
            }
            if (at.wrapped.lines < 2) {
              found.push(`${density} ${name}: the long title did not wrap`);
            }
            if (!(at.wrapped.off <= 0.5)) {
              found.push(
                `${density} ${name}, wrapped: ${at.wrapped.off.toFixed(2)}px off`,
              );
            }
          }
          if (!(Math.abs(sharing.left - lens) <= 0.5)) {
            found.push(
              `${density} sharing: the icon starts ${(sharing.left - lens).toFixed(2)}px from the field's`,
            );
          }
        } finally {
          await settled();
          await context.close();
        }
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: #423. The licence notices list every direct dependency (about forty rows), and stretched
  // Settings > About to several screens. The table scrolls inside a box bounded by the viewport, with
  // its header kept in view, so the page keeps its length and the column names stay readable at the
  // last row. Measured on a phone and on a desktop, where the bound is a share of the window.
  test.skipIf(!browserInstalled)(
    "the licence table scrolls in its own box with its header in view, on a phone and a desktop",
    async () => {
      const { cookieValue } = await seeded();
      for (const viewport of [
        { width: 390, height: 844 },
        { width: 1280, height: 800 },
      ]) {
        const label = `${viewport.width}x${viewport.height}`;
        const context = await browser.newContext({ viewport });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          await context.route(
            (url) => url.origin !== new URL(origin).origin,
            (route) => route.abort(),
          );
          const page = await context.newPage();
          await page.goto(`${origin}/org/settings/about`);
          const region = page.getByRole("region", { name: /dependenc/i });
          await region.getByRole("table").waitFor({ timeout: 15_000 });
          const box = await region.evaluate((el) => ({
            height: el.clientHeight,
            content: el.scrollHeight,
          }));
          // the list is longer than the box, so the box is what bounds it
          expect(box.content, label).toBeGreaterThan(box.height);
          expect(box.height, label).toBeLessThanOrEqual(viewport.height * 0.7);
          // and on a phone it still shows a useful stretch of rows
          expect(box.height, label).toBeGreaterThanOrEqual(240);
          await region.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
          });
          const header = region.getByRole("columnheader", { name: "Package" });
          const lastRow = region.getByRole("row").last();
          const r = await region.boundingBox();
          const h = await header.boundingBox();
          const l = await lastRow.boundingBox();
          if (!r || !h || !l) throw new Error(`${label}: no box`);
          expect(h.y, label).toBeGreaterThanOrEqual(r.y - 1);
          expect(h.y + h.height, label).toBeLessThanOrEqual(r.y + r.height);
          expect(l.y + l.height, label).toBeLessThanOrEqual(r.y + r.height + 1);
          // the header does not sit over the last row it scrolled to
          expect(l.y, label).toBeGreaterThanOrEqual(h.y + h.height - 1);
        } finally {
          await context.close();
        }
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/fullstack-master#882, fazer-ai/projects#1253. A segmented control that did not fit wrapped onto a second line, its last option
  // alone below the rest. It now never wraps: it condenses (the chosen option whole, the others icon
  // and count) and, below that, becomes a menu button. happy-dom has no layout, so this narrows the
  // real control in Chromium past each of its own natural widths and reads which layout it took.
  test.skipIf(!browserInstalled)(
    "a segmented control too wide for its room condenses, then becomes a menu, and never wraps",
    async () => {
      const { cookieValue } = await seeded();
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
      });
      try {
        await context.addCookies([
          { name: "projects_auth_token", value: cookieValue, url: origin },
        ]);
        await context.route(
          (url) => url.origin !== new URL(origin).origin,
          (route) => route.abort(),
        );
        const page = await context.newPage();
        await page.goto(`${origin}/org/inbox`);
        await page
          .locator("main [role=radiogroup]")
          .first()
          .waitFor({ state: "attached", timeout: 15_000 });
        const natural = await page.evaluate(() => {
          const group = document.querySelector("main [role=radiogroup]");
          const box = group?.parentElement;
          if (!box?.parentElement) throw new Error("no segmented control");
          box.parentElement.dataset.probe = "segmented";
          // NOTE: the Inbox's row also holds the kind's native select, so what the control became is
          // read inside its own box.
          box.dataset.probeBox = "";
          // NOTE: the first child of the box holds the two measured copies, full then condensed.
          const [full, condensed] = Array.from(
            box.firstElementChild?.children ?? [],
          ) as HTMLElement[];
          if (!full || !condensed) throw new Error("no hidden copies");
          return { full: full.scrollWidth, condensed: condensed.scrollWidth };
        });
        expect(natural.condensed).toBeLessThan(natural.full);
        const at = async (width: number) => {
          await page.evaluate((w) => {
            const holder = document.querySelector<HTMLElement>(
              "[data-probe=segmented]",
            );
            if (holder) holder.style.width = `${w}px`;
          }, width);
          await page.waitForTimeout(150);
          return page.evaluate(() => {
            const holder = document.querySelector("[data-probe=segmented]");
            const group = holder?.querySelector("[role=radiogroup]");
            const shown = group
              ? Array.from(group.querySelectorAll("label")).map((label) => {
                  const name = label.querySelector("span");
                  return name ? !name.classList.contains("sr-only") : false;
                })
              : [];
            const tops = group
              ? new Set(
                  Array.from(group.querySelectorAll("label")).map((label) =>
                    Math.round(label.getBoundingClientRect().top),
                  ),
                ).size
              : 0;
            return {
              radios: group?.querySelectorAll("input[type=radio]").length ?? 0,
              names: shown.filter(Boolean).length,
              lines: tops,
              menu: holder
                ?.querySelector("[data-probe-box]")
                ?.querySelectorAll("button[aria-haspopup=menu]").length,
              select: holder
                ?.querySelector("[data-probe-box]")
                ?.querySelectorAll("select").length,
            };
          });
        };
        expect(await at(natural.full + 40)).toEqual({
          radios: 3,
          names: 3,
          lines: 1,
          menu: 0,
          select: 0,
        });
        expect(await at(natural.condensed + 10)).toEqual({
          radios: 3,
          names: 1,
          lines: 1,
          menu: 0,
          select: 0,
        });
        expect(await at(natural.condensed - 30)).toEqual({
          radios: 0,
          names: 0,
          lines: 0,
          menu: 1,
          select: 0,
        });
        expect((await at(natural.full + 40)).names).toBe(3);
        // NOTE: the measured copies are wider than a narrow control; they must not give the page a
        // horizontal scrollbar.
        await page.setViewportSize({ width: 240, height: 900 });
        await page.evaluate(() => {
          const holder = document.querySelector<HTMLElement>(
            "[data-probe=segmented]",
          );
          if (holder) holder.style.width = "";
        });
        await page.waitForTimeout(150);
        const overflow = await page.evaluate(() => {
          const main = document.querySelector("main");
          return main ? main.scrollWidth - main.clientWidth : -1;
        });
        expect(overflow).toBe(0);
      } finally {
        await context.close();
      }
    },
    120_000,
  );
  // NOTE: fazer-ai/projects#1253 (Codex r4 on #1280). The scope tabs, with an icon each, pushed the
  // board toolbar's last controls past the panel's edge on a person's page (whose four scopes have
  // counts) above `sm`. Where they do not fit what the other controls leave, they are the menu.
  test.skipIf(!browserInstalled)(
    "the scope tabs never push a board toolbar's controls past the panel, at any width or density, with the search open or closed",
    async () => {
      const cookieValue = await modalSession();
      const context = await browser.newContext({
        viewport: { width: 640, height: 700 },
      });
      try {
        await context.addCookies([
          { name: "projects_auth_token", value: cookieValue, url: origin },
        ]);
        await context.route(
          (url) => url.origin !== new URL(origin).origin,
          (route) => route.abort(),
        );
        const past: string[] = [];
        for (const density of ["comfortable", "compact"]) {
          const page = await context.newPage();
          await page.addInitScript((value: string) => {
            localStorage.setItem("@app:language", "pt-BR");
            localStorage.setItem("@app:density", value);
          }, density);
          for (const [path, search] of [
            ["/org/pessoas/ana", false],
            ["/org/minhas", false],
            // NOTE: Codex r5 on #1280: on a phone the open search leaves the menu's button little
            // room, and its field replaces the search button, which the tabs measure again.
            ["/org/pessoas/ana", true],
            ["/org/minhas", true],
          ] as const) {
            await page.setViewportSize({ width: 320, height: 700 });
            await page.goto(`${origin}${path}`);
            await page
              .getByRole("toolbar")
              .first()
              .waitFor({ timeout: 15_000 });
            if (search)
              await page
                .getByRole("toolbar")
                .first()
                .getByRole("button", { name: "Filtrar esta lista" })
                .click();
            // NOTE: below 400 px the open search's field (115 px at least) and the layout toggle
            // leave no room even for the menu's icon and arrow in the comfortable density: main ran
            // past the panel there before the icons (65 px at 320, 52 at 360), and this PR less.
            for (let width = search ? 400 : 320; width <= 1280; width += 40) {
              await page.setViewportSize({ width, height: 700 });
              // NOTE: the layout settles over a frame or two after a resize: wait for the toolbar
              // to fit rather than for a fixed time, and record the width where it never does.
              const fits = await page
                .waitForFunction(
                  () => {
                    const main = document.getElementById("main-content");
                    const bar = document.querySelector("[role=toolbar]");
                    if (!main || !bar) return false;
                    const edge =
                      main.getBoundingClientRect().right -
                      Number.parseFloat(getComputedStyle(main).paddingRight);
                    return [...bar.querySelectorAll("button, a, input")].every(
                      (el) => {
                        const r = el.getBoundingClientRect();
                        if (r.width === 0) return true;
                        // NOTE: fazer-ai/projects#1300. And no control's icon past its own edge: the
                        // count pushed the scope button's arrow over the layout toggle.
                        const inside = [
                          ...el.querySelectorAll(":scope > svg"),
                        ].every(
                          (icon) =>
                            icon.getBoundingClientRect().right <= r.right + 1,
                        );
                        return inside && r.right <= edge + 1;
                      },
                    );
                  },
                  undefined,
                  { timeout: 3_000 },
                )
                .then(() => true)
                .catch(() => false);
              if (!fits)
                past.push(
                  `${density} ${path}${search ? " search" : ""} ${width}`,
                );
            }
          }
          await page.close();
        }
        expect(past).toEqual([]);
      } finally {
        await context.close();
      }
    },
    120_000,
  );
  // NOTE: fazer-ai/projects#1300. The test above opens the search and then resizes the window, which
  // measures the tabs again by itself. Here the window keeps its width, so only the search opening
  // and closing can.
  test.skipIf(!browserInstalled)(
    "opening and closing a toolbar's search turns the scope tabs into the menu and back, with the window at one width",
    async () => {
      const cookieValue = await modalSession();
      const context = await browser.newContext({
        viewport: { width: 640, height: 700 },
      });
      try {
        await context.addCookies([
          { name: "projects_auth_token", value: cookieValue, url: origin },
        ]);
        await context.route(
          (url) => url.origin !== new URL(origin).origin,
          (route) => route.abort(),
        );
        const page = await context.newPage();
        await page.addInitScript(() => {
          localStorage.setItem("@app:language", "pt-BR");
          localStorage.setItem("@app:density", "comfortable");
        });
        await page.goto(`${origin}/org/pessoas/ana`);
        const bar = page.getByRole("toolbar").first();
        const tab = bar.locator("nav a[aria-current=page]");
        const menu = bar.locator("nav button[aria-haspopup=menu]");
        const search = bar.getByRole("button", { name: "Filtrar esta lista" });
        await search.waitFor({ timeout: 15_000 });
        // NOTE: the narrowest window whose toolbar holds the tabs, which leaves no room for the field.
        let width = 640;
        for (; width <= 1280; width += 10) {
          await page.setViewportSize({ width, height: 700 });
          await page.waitForTimeout(100);
          if (await tab.isVisible()) break;
        }
        expect(await tab.isVisible()).toBe(true);
        // NOTE: more than once, since a change nobody observes is still measured now and then, when
        // something else in the row changes size in the same frame.
        for (let round = 0; round < 6; round += 1) {
          await search.click();
          await menu.waitFor({ state: "visible", timeout: 3_000 });
          expect(await tab.isVisible()).toBe(false);
          await page.keyboard.press("Escape");
          await tab.waitFor({ state: "visible", timeout: 3_000 });
          expect(await menu.isVisible()).toBe(false);
        }
        // NOTE: on a phone with the search open the button has room for its icon and arrow alone: its
        // name goes whole, never cut to a sliver of its first letter.
        await page.setViewportSize({ width: 400, height: 700 });
        await search.click();
        await page.waitForTimeout(300);
        const name = await menu.evaluate((button) => {
          const box = button.querySelector(".truncate")?.parentElement;
          const text = button.querySelector(".truncate");
          if (!box || !text) return null;
          return {
            shown:
              text.getBoundingClientRect().top <
              box.getBoundingClientRect().bottom - 1,
            width: box.getBoundingClientRect().width,
          };
        });
        expect(name?.width).toBeLessThan(24);
        expect(name?.shown).toBe(false);
      } finally {
        await context.close();
      }
    },
    120_000,
  );
  // NOTE: fazer-ai/fullstack-master#882, fazer-ai/projects#1253. In a settings row the control sits in a box sized to its content: a control that
  // condensed on a phone kept the condensed width when the row widened again, because the box only
  // ever saw the layout on screen. Narrow, then wide: every label is back.
  test.skipIf(!browserInstalled)(
    "a segmented control that condensed in a settings row shows every label again when the row widens",
    async () => {
      const { cookieValue } = await seeded();
      const context = await browser.newContext({
        viewport: { width: 1280, height: 900 },
      });
      try {
        await context.addCookies([
          { name: "projects_auth_token", value: cookieValue, url: origin },
        ]);
        await context.route(
          (url) => url.origin !== new URL(origin).origin,
          (route) => route.abort(),
        );
        const page = await context.newPage();
        const labels = () =>
          page.evaluate(
            () =>
              Array.from(
                document.querySelectorAll(
                  "main [role=radiogroup] label > span",
                ),
              ).filter((span) => !span.classList.contains("sr-only")).length,
          );
        await page.goto(`${origin}/org/settings/preferences`);
        await page
          .locator("main [role=radiogroup]")
          .first()
          .waitFor({ state: "attached", timeout: 15_000 });
        const wide = await labels();
        await page.setViewportSize({ width: 260, height: 900 });
        await page.waitForTimeout(300);
        // NOTE: fazer-ai/projects#1300. It did condense, or the return below would prove nothing (at
        // 300px these labels still fit).
        expect(await labels()).toBeLessThan(wide);
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.waitForTimeout(300);
        expect(await labels()).toBe(wide);
      } finally {
        await context.close();
      }
    },
    120_000,
  );
  // NOTE: fazer-ai/projects#1112 (the template's #781). The Admin's sections and Settings' share one
  // navigation, with no tabs on top: where the screen's own area is 48rem wide or more, a column of
  // the sections in named groups beside the content; below it the root is the list of sections in a
  // card per group and a section opens alone under "← <screen>" with its name as the title. In both
  // languages and densities, at the issue's windows, nothing the section draws runs out of its box
  // and the page never scrolls sideways.
  test.skipIf(!browserInstalled)(
    "the Admin and Settings show their sections as a column in groups where wide, and a list at the root and the section alone where narrow",
    async () => {
      // NOTE: the long-named MCP client, organization and deletion below are outside what the reset
      // of each test clears (the client is the instance's, not a person's); they are dropped before
      // the test and after it, whether it passes or not (Codex r11 on #986).
      const LONG_CLIENT = "M".repeat(200);
      // NOTE: an address longer than the users table's email column (verifier on #986).
      const LONG_EMAIL = `${"maximiliano.alexandrino".repeat(3)}@example.com`;
      const LONG_ORGANIZATION = "E".repeat(ORGANIZATION_NAME_MAX_LENGTH);
      const dropLongFixtures = async () => {
        await prisma.deletionRequest.deleteMany({});
        // NOTE: and the client `seed` registers, which no reset reaches either (Codex r22 on #986).
        await prisma.mcpOAuthClient.deleteMany({
          where: { name: { in: [LONG_CLIENT, "Layout client"] } },
        });
        await dropOtherOrganizations();
      };
      await dropLongFixtures();
      try {
        const { cookie, cookieValue } = await seeded();
        // NOTE: a live key, so the agents section draws the Revoke the list must keep inside its card
        // (Codex r7 on #986).
        await createKeyByCookie(cookie, {
          name: "notebook",
          scopes: ["read", "write"],
        });
        // NOTE: an MCP client named with the longest name registration takes and no space: beside the
        // section column it wraps inside its own column (Codex r10 on #986).
        await call(cookie, "/api/mcp/oauth/register", {
          client_name: LONG_CLIENT,
          redirect_uris: ["http://127.0.0.1:7777/callback"],
        });
        // NOTE: and an organization named with the longest name and no space, scheduled for deletion.
        const longOrg = await createOrganization(prisma, {
          slug: "empresa-longa",
          name: LONG_ORGANIZATION,
        });
        const ana = await prisma.user.findFirstOrThrow({
          where: { email: "ana@example.com" },
        });
        await prisma.deletionRequest.create({
          data: {
            subject: "organization",
            orgId: longOrg.id,
            subjectName: LONG_ORGANIZATION,
            subjectSlug: "empresa-longa",
            requestedVia: "operator",
            operatorId: ana.id,
            // NOTE: a reason as long as it may be with no space (a pasted ticket URL).
            reason: "R".repeat(DELETION_REASON_MAX_LENGTH),
            dueAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
          },
        });
        // NOTE: a display name with no space, the longest a person may have, owns an agent the agents section lists: nothing it draws
        // may push the page sideways (Codex r6 on #986).
        const longName = await createHuman({
          email: LONG_EMAIL,
          handle: "long-name",
          name: "N".repeat(NAME_MAX_LENGTH),
        });
        // NOTE: and a deletion that person cancelled, whose line names them (Codex r17 on #986).
        await prisma.deletionRequest.create({
          data: {
            subject: "organization",
            orgId: longOrg.id,
            subjectName: "Cancelada",
            subjectSlug: "cancelada",
            requestedVia: "operator",
            operatorId: ana.id,
            reason: "Pedido do cliente",
            dueAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
            canceledAt: new Date(),
            settledAt: new Date(),
            canceledById: longName.id,
            canceledVia: "operator",
          },
        });
        const seen: unknown[] = [];
        for (const [
          path,
          width,
          height,
          language,
          density,
          shows,
        ] of SECTIONS_CASES) {
          const context = await browser.newContext({
            viewport: { width, height },
          });
          try {
            await context.addCookies([
              { name: "projects_auth_token", value: cookieValue, url: origin },
            ]);
            await context.route(
              (url) => url.origin !== new URL(origin).origin,
              (route) => route.abort(),
            );
            await context.addInitScript(
              (stored: { language: string; density: string }) => {
                localStorage.setItem("@app:language", stored.language);
                localStorage.setItem("@app:density", stored.density);
              },
              { language, density },
            );
            const page = await context.newPage();
            await page.goto(`${origin}${path}`);
            await page
              .locator("main")
              .getByText(
                shows === "index"
                  ? language === "en"
                    ? /^Profile$|^Users$/
                    : /^Perfil$|^Usuários$/
                  : path.endsWith("/agents")
                    ? "@ana-agente"
                    : path.endsWith("/mcp-clients")
                      ? "Layout client"
                      : path.endsWith("/deletions")
                        ? "/empresa-longa"
                        : path.endsWith("/limits")
                          ? "AGENT_REQUESTS_PER_MIN_PER_PERSON"
                          : path.endsWith("/destinations")
                            ? "No destinations"
                            : path.endsWith("/security")
                              ? /Senha|Password/
                              : "ana@example.com",
              )
              .filter({ visible: true })
              .first()
              .waitFor({ timeout: 15_000 });
            const admin = path.includes("/admin");
            const navName = admin
              ? language === "en"
                ? "Admin sections"
                : "Seções do admin"
              : language === "en"
                ? "Settings sections"
                : "Seções de configurações";
            seen.push({
              path,
              width,
              language,
              density,
              ...(await page.evaluate(
                ({ longTitles, longEmail, navName }) => {
                  const nav = [...document.querySelectorAll("nav")].find(
                    (el) => el.getAttribute("aria-label") === navName,
                  );
                  const links = nav ? [...nav.querySelectorAll("a")] : [];
                  // NOTE: the text's own width against its box, both fractional: scrollWidth and
                  // clientWidth round in opposite directions and call a whole label cut by 1 px.
                  const cut = links
                    .flatMap((a) => [...a.querySelectorAll("[data-label]")])
                    .filter((label) => {
                      const range = document.createRange();
                      range.selectNodeContents(label);
                      return (
                        range.getBoundingClientRect().width >
                        label.getBoundingClientRect().width + 0.5
                      );
                    })
                    .map((label) => label.textContent);
                  // NOTE: on a phone the users table scrolls inside its card by design (fixed columns);
                  // on a desktop no table on screen scrolls inside its card.
                  const scrolled =
                    innerWidth > 640
                      ? [...document.querySelectorAll("main table")]
                          .filter(
                            (table) => (table as HTMLElement).offsetParent,
                          )
                          .map((table) => table.parentElement as HTMLElement)
                          .map((box) => box.scrollWidth - box.clientWidth)
                      : [];
                  const content = document.querySelector(
                    "[data-sections] > div:not([hidden])",
                  );
                  const h1 = document.querySelector("main h1");
                  const back = document.querySelector("[data-section-back]");
                  const groupNames = nav
                    ? [
                        ...nav.querySelectorAll(
                          ":scope > div > p, :scope > div > h2",
                        ),
                      ].length
                    : 0;
                  return {
                    shows: nav?.hasAttribute("data-section-rail")
                      ? "rail"
                      : nav?.hasAttribute("data-section-index")
                        ? "index"
                        : back
                          ? "detail"
                          : "none",
                    // NOTE: the rail and the list name their groups; a section alone shows none.
                    groups: groupNames > 1,
                    links: links.length,
                    // NOTE: the rail sits beside the content, never above it.
                    beside: (() => {
                      if (!nav?.hasAttribute("data-section-rail")) return null;
                      const r = nav.getBoundingClientRect();
                      const c = document
                        .querySelector(
                          "[data-sections] > div:not([hidden]) > div:last-child",
                        )
                        ?.getBoundingClientRect();
                      return !!c && c.left >= r.right && c.top < r.bottom;
                    })(),
                    // NOTE: where a section is open, the content shows; at the root of a narrow screen
                    // it is hidden under the list.
                    content: !!content,
                    title: h1?.textContent ?? null,
                    back: back?.textContent ?? null,
                    // NOTE: no tabs on top: an in-page tablist inside a section (the users' status)
                    // is the section's own.
                    tabs: [
                      ...document.querySelectorAll("main [role=tablist]"),
                    ].filter((list) => !list.closest("[data-section-body]"))
                      .length,
                    current: links
                      .filter((a) => a.getAttribute("aria-current") === "page")
                      .map((a) => new URL(a.href).pathname),
                    cut,
                    overflow: Math.max(0, ...scrolled),
                    // NOTE: every MCP client's and scheduled deletion's name inside its column.
                    // NOTE: on the routes that list them, every title on screen ends inside its column,
                    // its text measured by a Range and not by its box, and the long one seeded for the
                    // route is among them (Codex r11 and r12 on #986).
                    rowTitles: /\/(mcp-clients|deletions)$/.test(
                      location.pathname,
                    )
                      ? (() => {
                          const titles = [
                            ...document.querySelectorAll("[data-row-title]"),
                          ].filter(
                            (title) => (title as HTMLElement).offsetParent,
                          );
                          const inside = titles.every((title) => {
                            const column = title.closest("[data-row-column]");
                            const range = document.createRange();
                            range.selectNodeContents(title);
                            const text = range.getBoundingClientRect();
                            const c = column?.getBoundingClientRect();
                            return (
                              !!c &&
                              text.left >= c.left - 0.5 &&
                              text.right <= c.right + 0.5
                            );
                          });
                          const seeded = titles.some((title) =>
                            longTitles.includes(title.textContent ?? ""),
                          );
                          return inside && seeded;
                        })()
                      : null,
                    // NOTE: in the Admin's section, no text runs past the box it is in, measured on the
                    // text itself (a Range), whatever the section draws (Codex r13 on #986). A box that
                    // clips its text on purpose (a truncated label, sr-only) is left out.
                    textOutside: (() => {
                      const content = document.querySelector(
                        "[data-section-content]",
                      );
                      if (!content) return [];
                      const walker = document.createTreeWalker(
                        content,
                        NodeFilter.SHOW_TEXT,
                      );
                      const outside: string[] = [];
                      for (
                        let node = walker.nextNode();
                        node;
                        node = walker.nextNode()
                      ) {
                        const box = node.parentElement;
                        if (!box?.offsetParent || !node.textContent?.trim())
                          continue;
                        // NOTE: a box that clips its text on purpose (a truncated label with its
                        // ellipsis, sr-only) is left out; a scroll container is not, so a cell of
                        // the users table that runs over the next one still fails (Codex r21 on
                        // #986).
                        let clipped = false;
                        for (
                          let el: Element | null = box;
                          el && el !== content;
                          el = el.parentElement
                        ) {
                          const style = getComputedStyle(el);
                          const clips =
                            style.overflowX === "hidden" ||
                            style.overflowX === "clip";
                          if (
                            clips &&
                            (style.textOverflow === "ellipsis" ||
                              (el as HTMLElement).clientWidth <= 1)
                          )
                            clipped = true;
                        }
                        if (clipped) continue;
                        const range = document.createRange();
                        range.selectNodeContents(node);
                        const text = range.getBoundingClientRect();
                        // NOTE: inside a list row, against the column the row gives its text,
                        // since a flex item grows with its word and would hold it in its own box
                        // (Codex r14 on #986).
                        // NOTE: and against the nearest box that is not inline, since an inline
                        // element is as wide as its unbroken word (Codex r20 on #986).
                        let holder: Element = box;
                        while (
                          holder.parentElement &&
                          holder !== content &&
                          getComputedStyle(holder).display === "inline"
                        ) {
                          holder = holder.parentElement;
                        }
                        const b = (
                          box.closest("[data-row-column]") ?? holder
                        ).getBoundingClientRect();
                        if (
                          text.right > b.right + 0.5 ||
                          text.left < b.left - 0.5
                        ) {
                          outside.push((node.textContent ?? "").slice(0, 20));
                        }
                      }
                      return outside;
                    })(),
                    // NOTE: on the users section the long address reads in one line, ending in an
                    // ellipsis where its box is narrower than it, never broken mid-word, and the
                    // element holds it whole for a screen reader (verifier on #986). The list a
                    // narrow card shows may have room for it whole (fazer-ai/projects#1112).
                    email: /\/admin\/users$/.test(location.pathname)
                      ? (() => {
                          const cell = [
                            ...document.querySelectorAll("[data-user-email]"),
                          ].find(
                            // NOTE: the one on screen: the list or the table, by the card's width
                            // (fazer-ai/projects#1112).
                            (e) =>
                              e.textContent === longEmail &&
                              (e as HTMLElement).offsetParent,
                          );
                          if (!cell) return "missing";
                          const range = document.createRange();
                          range.selectNodeContents(cell);
                          const lines = new Set(
                            [...range.getClientRects()]
                              .filter((r) => r.width > 0)
                              .map((r) => Math.round(r.top)),
                          ).size;
                          const style = getComputedStyle(cell);
                          return lines === 1 &&
                            style.textOverflow === "ellipsis" &&
                            cell.textContent === longEmail
                            ? "one line"
                            : `${lines} lines, ${style.textOverflow}`;
                        })()
                      : null,
                    // NOTE: the page itself never scrolls sideways.
                    pageOverflow: (() => {
                      const main = document.querySelector(
                        "main",
                      ) as HTMLElement;
                      return Math.max(0, main.scrollWidth - main.clientWidth);
                    })(),
                    // NOTE: which of the agents' two views is on screen, read from the elements and not
                    // inferred from a scrollbar (Codex r6 on #986).
                    agents: location.pathname.endsWith("/admin/agents")
                      ? (() => {
                          const views = [
                            ...document.querySelectorAll("main ul, main table"),
                          ].filter(
                            (view) => (view as HTMLElement).offsetParent,
                          );
                          const box = views[0]?.getBoundingClientRect();
                          const revokes = views
                            .flatMap((view) => [
                              ...view.querySelectorAll("button"),
                            ])
                            .filter((b) =>
                              /revog|revoke/i.test(b.textContent ?? ""),
                            );
                          return {
                            views: [
                              ...new Set(
                                views.map((v) => v.tagName.toLowerCase()),
                              ),
                            ],
                            // NOTE: every Revoke on screen, and at least one, inside the list.
                            revoke:
                              revokes.length > 0 &&
                              revokes.filter((button) => {
                                const r = button.getBoundingClientRect();
                                return (
                                  box &&
                                  r.width > 0 &&
                                  r.left >= box.left - 0.5 &&
                                  r.right <= box.right + 0.5
                                );
                              }).length === revokes.length,
                          };
                        })()
                      : null,
                  };
                },
                {
                  longTitles: [LONG_CLIENT, LONG_ORGANIZATION],
                  longEmail: LONG_EMAIL,
                  navName,
                },
              )),
            });
          } finally {
            await context.close();
          }
        }
        const titles: Record<string, [string, string]> = {
          users: ["Usuários", "Users"],
          destinations: ["Destinos dos relatos", "Report destinations"],
          security: ["Segurança", "Security"],
        };
        expect(seen).toEqual(
          SECTIONS_CASES.map(([path, width, , language, density, shows]) => {
            const admin = path.includes("/admin");
            const section = path.split("/").at(-1) ?? "";
            const screenTitle = admin
              ? language === "en"
                ? "Admin Panel"
                : "Painel Administrativo"
              : language === "en"
                ? "Settings"
                : "Configurações";
            return {
              path,
              width,
              language,
              density,
              shows,
              groups: shows !== "detail",
              links:
                shows === "detail"
                  ? 0
                  : admin
                    ? ADMIN_SECTION_COUNT
                    : SETTINGS_SECTION_COUNT,
              beside: shows === "rail" ? true : null,
              content: shows !== "index",
              title:
                shows === "detail"
                  ? (titles[section]?.[language === "en" ? 1 : 0] ?? null)
                  : screenTitle,
              back: shows === "detail" ? screenTitle : null,
              tabs: 0,
              current: shows === "rail" ? [path] : [],
              cut: [],
              overflow: 0,
              pageOverflow: 0,
              textOutside: [],
              rowTitles: /\/(mcp-clients|deletions)$/.test(path) ? true : null,
              email: path.endsWith("/admin/users") ? "one line" : null,
              agents:
                path.endsWith("/agents") && admin
                  ? { views: ["ul"], revoke: true }
                  : null,
            };
          }),
        );
      } finally {
        await dropLongFixtures();
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#1112 (verifier on #1265). Where wide, the column of sections stays at
  // the same height from the first pixel scrolled to the end of a long section: below the screen's
  // title it scrolled up by the title's height before it stuck, and taller than the room it was
  // pushed up at the end of the scroll.
  test.skipIf(!browserInstalled)(
    "the column of sections never moves while the section scrolls, from the first pixel to the end, and shows its active link",
    async () => {
      const cookieValue = await modalSession();
      const cases = [
        "/org/settings/security",
        "/org/settings/profile",
        "/org/admin/limits",
        // NOTE: the last section, whose link sits below a capped column's room at 1366x500.
        "/org/settings/about",
      ].flatMap((path) =>
        (
          [
            [1366, 500],
            [1920, 600],
          ] as const
        ).map(([width, height]) => [path, width, height] as const),
      );
      const seen: Record<string, number[]> = {};
      const activeShown: Record<string, boolean> = {};
      for (const [path, width, height] of cases) {
        const context = await browser.newContext({
          viewport: { width, height },
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          await context.route(
            (url) => url.origin !== new URL(origin).origin,
            (route) => route.abort(),
          );
          const page = await context.newPage();
          await page.goto(`${origin}${path}`);
          await page
            .locator("[data-section-rail]")
            .waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          activeShown[`${path} ${width}x${height}`] = await page.evaluate(
            () => {
              const rail = document.querySelector(
                "[data-section-rail]",
              ) as HTMLElement;
              const link = rail.querySelector("[aria-current=page]");
              if (!link) return false;
              const box = rail.getBoundingClientRect();
              const at = link.getBoundingClientRect();
              return at.top >= box.top - 0.5 && at.bottom <= box.bottom + 0.5;
            },
          );
          seen[`${path} ${width}x${height}`] = await page.evaluate(async () => {
            const main = document.getElementById("main-content") as HTMLElement;
            const rail = document.querySelector(
              "[data-section-rail]",
            ) as HTMLElement;
            const end = main.scrollHeight - main.clientHeight;
            const tops: number[] = [];
            for (const y of [0, 1, 40, 76, Math.round(end / 2), end]) {
              main.scrollTop = y;
              await new Promise((done) =>
                requestAnimationFrame(() => requestAnimationFrame(done)),
              );
              tops.push(
                Math.round(
                  rail.getBoundingClientRect().top -
                    main.getBoundingClientRect().top,
                ),
              );
            }
            // NOTE: a page that does not scroll proves nothing.
            return end > 100 ? tops : [];
          });
        } finally {
          await context.close();
        }
      }
      for (const [key, tops] of Object.entries(seen)) {
        expect({ key, scrolls: tops.length > 0 }).toEqual({
          key,
          scrolls: true,
        });
        expect({ key, tops: new Set(tops).size }).toEqual({ key, tops: 1 });
        expect({ key, activeShown: activeShown[key] }).toEqual({
          key,
          activeShown: true,
        });
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#703 (verifier on #986). Each of the Admin's paged lists sizes its page from
  // the room below everything that stands above its first row on the subpage (the title, the
  // section links, the totals, the search, the form), so the page's last row ends inside the window,
  // or the page is at its floor of five rows. Measured at 1440x900 and 390x900 with more than one
  // page of each list.
  test.skipIf(!browserInstalled)(
    "the Admin's paged lists fill the window with their page and end it inside, or hold the floor of five rows",
    async () => {
      const dropPagedFixtures = async () => {
        await prisma.deletionRequest.deleteMany({});
        await dropOtherOrganizations();
      };
      await dropPagedFixtures();
      try {
        // NOTE: a session only: the lists need no OAuth client (Codex r22 on #986).
        const cookieValue = await modalSession();
        const ana = await prisma.user.findFirstOrThrow({
          where: { email: "ana@example.com" },
        });
        // NOTE: in bulk: the people in one insert (the users list reads nothing else of them), and
        // the organizations, each with its deletion, ten at a time (Codex r17 on #986).
        const numbers = Array.from({ length: 60 }, (_, i) =>
          String(i).padStart(2, "0"),
        );
        await prisma.user.createMany({
          data: numbers.map((n) => ({
            email: `pessoa-${n}@example.com`,
            handle: `pessoa-${n}`,
            name: `Pessoa ${n}`,
            timezone: "America/Sao_Paulo",
          })),
        });
        const dueAt = new Date(Date.now() + 30 * 24 * 3600 * 1000);
        // NOTE: every write of a batch settles before a failure propagates, so the cleanup in
        // `finally` never races a write still in flight (Codex r18 on #986).
        for (let start = 0; start < numbers.length; start += 10) {
          const settled = await Promise.allSettled(
            numbers.slice(start, start + 10).map(async (n) => {
              const org = await createOrganization(prisma, {
                slug: `empresa-${n}`,
                name: `Empresa ${n}`,
              });
              await prisma.deletionRequest.create({
                data: {
                  subject: "organization",
                  orgId: org.id,
                  subjectName: `Empresa ${n}`,
                  subjectSlug: `empresa-${n}`,
                  requestedVia: "operator",
                  operatorId: ana.id,
                  reason: "Pedido do cliente",
                  dueAt,
                },
              });
            }),
          );
          const failed = settled.find((result) => result.status === "rejected");
          if (failed) throw failed.reason;
        }
        const seen: unknown[] = [];
        const cases = [
          "/org/admin/users",
          "/org/admin/organizations",
          "/org/admin/deletions",
        ].flatMap((path) => [1440, 390].map((width) => [path, width] as const));
        for (const [path, width] of cases) {
          const context = await browser.newContext({
            viewport: { width, height: 900 },
          });
          try {
            await context.addCookies([
              { name: "projects_auth_token", value: cookieValue, url: origin },
            ]);
            await context.route(
              (url) => url.origin !== new URL(origin).origin,
              (route) => route.abort(),
            );
            const page = await context.newPage();
            await page.goto(`${origin}${path}`);
            await page
              .locator("[data-page-row]")
              .filter({ visible: true })
              .first()
              .waitFor({ timeout: 15_000 });
            // NOTE: the page size settles after a measure and a refetch of the fitted page, which
            // may take any time: wait for the condition itself, and read it once the network is
            // quiet, so a fit that holds only until the refetch lands still fails (Codex r17 on #986).
            // NOTE: against the bottom of what the scroll area shows, inside its padding, which is
            // what clips the rows and what the fit reserves; not the window's (Codex r19 on #986).
            const fits = () => {
              const rows = [
                ...document.querySelectorAll("main [data-page-row]"),
              ].filter((row) => (row as HTMLElement).offsetParent);
              const last = rows.at(-1)?.getBoundingClientRect();
              const area = document.querySelector(
                "#main-content",
              ) as HTMLElement;
              const bottom =
                area.getBoundingClientRect().top +
                area.clientTop +
                area.clientHeight -
                (Number.parseFloat(getComputedStyle(area).paddingBottom) || 0);
              // NOTE: and the room left under the box that holds the rows (the card, its padding
              // below the last row included), which a page that uses the screen keeps under one row
              // (Codex r22 on #986, docs/pagination.md).
              const first = rows[0]?.getBoundingClientRect();
              const rowHeight =
                first && last ? (last.bottom - first.top) / rows.length : 0;
              let holder = rows.at(-1)?.parentElement ?? null;
              while (
                holder &&
                last &&
                holder.getBoundingClientRect().bottom <= last.bottom + 0.5
              ) {
                holder = holder.parentElement;
              }
              const end = holder?.getBoundingClientRect().bottom ?? 0;
              return {
                rows: rows.length,
                inside:
                  !!last && last.bottom <= Math.min(innerHeight, bottom) + 0.5,
                spare: Math.min(innerHeight, bottom) - end,
                rowHeight,
              };
            };
            await page
              .waitForFunction(
                `(() => { const r = (${fits})(); return r.inside || r.rows === 5; })()`,
                undefined,
                { timeout: 15_000 },
              )
              .catch(() => undefined);
            await page.waitForLoadState("networkidle");
            const reading = await page.evaluate(fits);
            // NOTE: a second page to go to, read from Next on page one: the bar is drawn for one
            // page too (Codex r21 on #986).
            const paged = await page
              .getByRole("button", {
                name: /pr\u00f3xima p\u00e1gina|next page/i,
              })
              .filter({ visible: true })
              .evaluateAll(
                (buttons) =>
                  buttons.filter(
                    (b) => b.getAttribute("aria-disabled") !== "true",
                  ).length,
              );
            seen.push({
              path,
              width,
              paged: paged > 0,
              fits: reading.inside || reading.rows === 5,
              // NOTE: and, above the floor, the card itself ends inside the scroll area, so a fit
              // that stops reserving what is below the rows fails (Codex r24 on #986).
              filled:
                reading.spare < reading.rowHeight &&
                (reading.spare >= -0.5 || reading.rows === 5),
              ...(reading.inside || reading.rows === 5
                ? {}
                : { rows: reading.rows }),
              // NOTE: compared unrounded, rounded only to say why it failed (Codex r23 on #986).
              ...(reading.spare < reading.rowHeight &&
              (reading.spare >= -0.5 || reading.rows === 5)
                ? {}
                : {
                    spare: Math.round(reading.spare),
                    rowHeight: Math.round(reading.rowHeight),
                  }),
            });
          } finally {
            await context.close();
          }
        }
        expect(seen).toEqual(
          cases.map(([path, width]) => ({
            path,
            width,
            paged: true,
            fits: true,
            filled: true,
          })),
        );
      } finally {
        await dropPagedFixtures();
      }
    },
    180_000,
  );

  // NOTE: fazer-ai/projects#997 (verifier on #1001). The agents' page sized with the sidebar collapsed,
  // a change of page refused (the 403 hides the card behind the notice) and confirmed by the read that
  // follows it, then the sidebar expanded: the card that came back is the one measured, so the page is
  // asked again with fewer rows and shows them. On the card that left, the width change measured
  // nothing and the page stayed at the collapsed sidebar's size.
  test.skipIf(!browserInstalled)(
    "the agents' page is measured again for a sidebar expanded after a refused change of page and its confirmation",
    async () => {
      const cookieValue = await modalSession();
      // NOTE: ten at a time, each settled before a failure propagates, so nothing is still being
      // written when the test ends (Codex r15 on #1001).
      for (let start = 0; start < 79; start += 10) {
        const settled = await Promise.allSettled(
          Array.from({ length: Math.min(10, 79 - start) }, (_, k) => {
            const n = String(start + k).padStart(2, "0");
            return createHuman({
              email: `agente-997-${n}@example.com`,
              handle: `agente-997-${n}`,
            });
          }),
        );
        const failed = settled.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
      }
      // NOTE: in English, which the range read below is written in (Codex r15 on #1001).
      const context = await browser.newContext({
        viewport: { width: 1400, height: 1300 },
        locale: "en-US",
      });
      try {
        await context.addCookies([
          { name: "projects_auth_token", value: cookieValue, url: origin },
        ]);
        await context.route(
          (url) => url.origin !== new URL(origin).origin,
          (route) => route.abort(),
        );
        const page = await context.newPage();
        const asked: string[] = [];
        page.on("request", (r) => {
          const url = new URL(r.url());
          if (url.pathname === "/api/v1/admin/agents")
            asked.push(url.searchParams.toString());
        });
        const rows = page.locator("main [data-page-row]").filter({
          visible: true,
        });
        const sidebarToggle = (name: RegExp) =>
          page.getByRole("button", { name }).filter({ visible: true }).first();
        const sizeOf = (query: string | undefined) =>
          Number(new URLSearchParams(query).get("pageSize"));
        // NOTE: the rows on screen (the table's; the phone's list is hidden), once they are that many.
        const rowsOnScreen = async (count: number) => {
          await page
            .waitForFunction(
              (wanted) =>
                [...document.querySelectorAll("main [data-page-row]")].filter(
                  (row) => (row as HTMLElement).offsetParent,
                ).length === wanted,
              count,
              { timeout: 10_000 },
            )
            .catch(() => undefined);
          return rows.count();
        };
        await page.goto(`${origin}/org/admin/agents`);
        await rows.first().waitFor({ timeout: 15_000 });
        await sidebarToggle(/^collapse|^recolher/i).click();
        await page.reload();
        await rows.first().waitFor({ timeout: 15_000 });
        await page.waitForLoadState("networkidle");
        const collapsed = sizeOf(asked.at(-1));
        expect(await rowsOnScreen(collapsed)).toBe(collapsed);
        let refused = 0;
        await page.route(
          (url) =>
            url.pathname === "/api/v1/admin/agents" &&
            url.searchParams.get("page") === "2",
          (route) => {
            if (refused++ > 0) return route.continue();
            return route.fulfill({
              status: 403,
              contentType: "application/json",
              body: JSON.stringify({ error: "Forbidden" }),
            });
          },
        );
        await page
          .getByRole("button", { name: /^(page|p\u00e1gina) 2$/i })
          .filter({ visible: true })
          .first()
          .click();
        await page
          .getByText(`${collapsed + 1} to ${collapsed * 2} of 80`)
          .first()
          .waitFor({ timeout: 15_000 });
        await page.waitForLoadState("networkidle");
        expect({
          refused,
          asked: asked.slice(-2),
        }).toEqual({
          refused: 2,
          asked: [
            `page=2&pageSize=${collapsed}`,
            `page=2&pageSize=${collapsed}`,
          ],
        });
        const before = asked.length;
        await sidebarToggle(/^expand|^expandir/i).click();
        // NOTE: the measure waits for the sidebar's width to settle, then a debounce: 5.5 s, as long
        // as the verifier waited.
        await page
          .waitForRequest(
            (r) => {
              const url = new URL(r.url());
              return (
                url.pathname === "/api/v1/admin/agents" &&
                sizeOf(url.searchParams.toString()) < collapsed
              );
            },
            { timeout: 5_500 },
          )
          .catch(() => undefined);
        await page.waitForLoadState("networkidle");
        const expanded = sizeOf(asked.at(-1));
        expect({
          asked: asked.length > before,
          smaller: expanded < collapsed,
        }).toEqual({ asked: true, smaller: true });
        expect(await rowsOnScreen(expanded)).toBe(expanded);
      } finally {
        await context.close();
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#1005. The exact time a key's cell opened (`TimeCell`, a popover since #992)
  // is placed beside its cell, and the cell lives in the keys' table, which scrolls sideways inside its
  // own box on a phone. Scrolled until the cell is out of that box, the popover was left floating over
  // the columns that took its place; the tooltip before #992 closed. It closes when its cell is cut
  // off, as the tooltip did. The cell is put just past the table's edge and still inside the window,
  // so it is the table that hides it and not the viewport (Codex r1 on #1007): happy-dom has no
  // layout to clip anything, so this is where it is measured.
  test.skipIf(!browserInstalled)(
    "the exact time a key's cell opened closes when the keys' table scrolls the cell out of view",
    async () => {
      const cookieValue = await modalSession();
      await createKeyByCookie(`projects_auth_token=${cookieValue}`, {
        name: "notebook",
        scopes: ["read"],
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
      });
      const viewport = { width: 390, height: 844 };
      const context = await browser.newContext({ viewport, locale: "en-US" });
      try {
        await context.addCookies([
          { name: "projects_auth_token", value: cookieValue, url: origin },
        ]);
        await context.route(
          (url) => url.origin !== new URL(origin).origin,
          (route) => route.abort(),
        );
        const page = await context.newPage();
        await page.goto(`${origin}/org/settings/agents`);
        const table = page.locator("table").filter({ hasText: "notebook" });
        await table.waitFor({ timeout: 15_000 });
        const scroller = table.locator("xpath=..");
        // NOTE: the last time cell of the row, the expiry, is the farthest from the table's start.
        const cell = table.locator("[data-event-time]").last();
        const box = page.getByRole("dialog", { name: "Exact time" });
        const edges = async () => {
          const [at, clip] = await Promise.all([
            cell.boundingBox(),
            scroller.boundingBox(),
          ]);
          if (!at || !clip) throw new Error("the cell or its table has no box");
          return { left: at.x, clipRight: clip.x + clip.width };
        };
        const scrollBy = async (delta: number | "end") => {
          await scroller.evaluate((el, by) => {
            el.scrollLeft = by === "end" ? el.scrollWidth : el.scrollLeft + by;
          }, delta);
          await page.evaluate(
            () =>
              new Promise((done) =>
                requestAnimationFrame(() => requestAnimationFrame(done)),
              ),
          );
        };
        await scrollBy("end");
        await cell.click();
        await box.waitFor({ state: "visible", timeout: 5_000 });
        // NOTE: the pointer off the table, or the cell the scroll brings under it opens on hover.
        await page.mouse.move(0, 0);
        // NOTE: and it leaves at once, with no exit animation: a fading box is still the layer an
        // Escape goes to (Codex r2 on #1007). Watched by its state, not by a clock.
        await page.evaluate(() => {
          const seen = window as unknown as { closedSeen?: boolean };
          seen.closedSeen = false;
          new MutationObserver(() => {
            if (
              document.querySelector(
                '[role="dialog"][aria-label="Exact time"][data-state="closed"]',
              )
            ) {
              seen.closedSeen = true;
            }
          }).observe(document.body, {
            subtree: true,
            childList: true,
            attributes: true,
            attributeFilter: ["data-state"],
          });
        });
        // NOTE: back just far enough that the cell starts 4px past the table's right edge.
        const shown = await edges();
        await scrollBy(shown.left - shown.clipRight - 4);
        const away = await edges();
        expect({
          pastTheTable: away.left >= away.clipRight,
          inTheWindow: away.left < viewport.width,
        }).toEqual({ pastTheTable: true, inTheWindow: true });
        await box.waitFor({ state: "detached", timeout: 2_000 });
        expect(
          await page.evaluate(
            () => (window as unknown as { closedSeen?: boolean }).closedSeen,
          ),
        ).toBe(false);
        // NOTE: closed, not hidden: the cell coming back does not bring it back.
        await scrollBy("end");
        expect(await box.count()).toBe(0);
      } finally {
        await context.close();
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#976. A segmented control without `fill` is as wide as its options in any
  // parent. The export's scope choice sits in a column flex parent, which blockifies an `inline-flex`
  // child and stretched its background to the section's edge; the group must end where its options do.
  test.skipIf(!browserInstalled)(
    "a segmented control without fill is as wide as its options in a column flex parent, on a phone and a desktop",
    async () => {
      const { cookieValue } = await seeded();
      for (const viewport of [
        { width: 390, height: 844 },
        { width: 1280, height: 800 },
      ]) {
        const label = `${viewport.width}x${viewport.height}`;
        const context = await browser.newContext({ viewport });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          await context.route(
            (url) => url.origin !== new URL(origin).origin,
            (route) => route.abort(),
          );
          const page = await context.newPage();
          await page.goto(`${origin}/org/settings/export-import`);
          const group = page.getByRole("radiogroup").first();
          await group.waitFor({ timeout: 15_000 });
          const measured = await group.evaluate((el) => {
            const style = getComputedStyle(el);
            const frame =
              Number.parseFloat(style.paddingLeft) +
              Number.parseFloat(style.paddingRight) +
              Number.parseFloat(style.borderLeftWidth) +
              Number.parseFloat(style.borderRightWidth);
            const gap = Number.parseFloat(style.columnGap) || 0;
            const kids = [...el.children];
            const options =
              kids.reduce(
                (sum, kid) => sum + kid.getBoundingClientRect().width,
                0,
              ) +
              gap * Math.max(0, kids.length - 1);
            return {
              width: el.getBoundingClientRect().width,
              options: options + frame,
              parent: (el.parentElement as HTMLElement).getBoundingClientRect()
                .width,
            };
          });
          expect(measured.parent, label).toBeGreaterThan(measured.options + 40);
          // NOTE: neither stretched past its options nor so narrow that one wraps to a second line.
          expect(
            Math.abs(measured.width - measured.options),
            label,
          ).toBeLessThanOrEqual(1);
        } finally {
          await context.close();
        }
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#1136. The import's file field was the browser's own input on a row it
  // shared with the "without files" switch: at 390px the switch took the row and left the input 7px
  // wide, and its button read "Choose fil". The field must show its whole button and the chosen
  // file's whole name, and the switch and the send button must each sit below the field.
  test.skipIf(!browserInstalled)(
    "the import's file field keeps its button and file name whole, with the switch and the send button below it, from 320px to a desktop",
    async () => {
      const { cookieValue } = await seeded();
      // NOTE: no hyphen, space or dot before the extension: a name the browser cannot break on its
      // own is the one that ran past the field.
      const name =
        "fazeraiprojectsexport20261212organizationwithattachments.zip";
      for (const viewport of [
        { width: 320, height: 700 },
        { width: 360, height: 740 },
        { width: 390, height: 844 },
        { width: 1280, height: 800 },
      ]) {
        const label = `${viewport.width}x${viewport.height}`;
        const context = await browser.newContext({ viewport, locale: "en-US" });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          await context.route(
            (url) => url.origin !== new URL(origin).origin,
            (route) => route.abort(),
          );
          const page = await context.newPage();
          await page.goto(`${origin}/org/settings/export-import`);
          const choose = page.getByRole("button", { name: "Choose file" });
          await choose.waitFor({ timeout: 15_000 });
          await choose.scrollIntoViewIfNeeded();
          const empty = page.getByText("No file chosen", { exact: true });
          expect(await empty.isVisible(), label).toBe(true);
          await page
            .locator('input[type="file"][accept*="zip"]')
            .setInputFiles({
              name,
              mimeType: "application/zip",
              buffer: Buffer.from("PK"),
            });
          const chosen = page.getByText(name, { exact: true });
          await chosen.waitFor({ timeout: 5_000 });
          // NOTE: the runs list below the form loads on its own, so every box is read in one frame.
          await page
            .locator(".animate-pulse")
            .first()
            .waitFor({ state: "detached", timeout: 15_000 });
          const m = await page.evaluate((fileName) => {
            const buttons = [...document.querySelectorAll("button")];
            const byText = (text: string) =>
              buttons.find((b) => b.textContent?.trim() === text);
            const choose = byText("Choose file");
            const send = byText("Send file");
            const toggle = [
              ...document.querySelectorAll('button[role="switch"]'),
            ].pop();
            const chosen = [...document.querySelectorAll("span")].find(
              (s) => s.textContent === fileName,
            );
            if (!choose || !send || !toggle || !chosen) return null;
            const rect = (el: Element) => el.getBoundingClientRect();
            const field = Math.max(rect(choose).bottom, rect(chosen).bottom);
            return {
              buttonWhole: choose.scrollWidth <= choose.clientWidth + 1,
              nameWhole:
                chosen.scrollWidth <= chosen.clientWidth + 1 &&
                rect(chosen).right <= document.documentElement.clientWidth,
              switchBelowField: rect(toggle).top >= field,
              sendBelowSwitch: rect(send).top >= rect(toggle).bottom,
              noSideScroll:
                document.documentElement.scrollWidth <=
                document.documentElement.clientWidth,
            };
          }, name);
          expect(m, label).toEqual({
            buttonWhole: true,
            nameWhole: true,
            switchBelowField: true,
            sendBelowSwitch: true,
            noSideScroll: true,
          });
        } finally {
          await context.close();
        }
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#237. More labels than the picker's list shows at once. Labels are not
  // emptied between tests (only `users` is), so each run names its own.
  async function seededTask() {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
      role: "ADMIN",
    });
    if (!origin) origin = await bootServer();
    const cookie = await sessionCookieFor(ana);
    const task = await post(cookie, "/api/v1/tasks", { title: "Picker" });
    const run = randomBytes(4).toString("hex");
    for (let i = 1; i <= 30; i++) {
      await post(cookie, "/api/v1/labels", {
        title: `label ${String(i).padStart(2, "0")} ${run}`,
      });
    }
    return {
      cookieValue: cookie.slice(cookie.indexOf("=") + 1),
      taskId: task.id,
    };
  }

  test.skipIf(!browserInstalled)(
    "the first-run screen, on a server that booted with nobody in the database",
    async () => {
      // NOTE: nothing is seeded; the first-run screen needs no ids.
      const unseeded = {
        projectId: "",
        viewSlug: "",
        taskId: "",
        consentUrl: "",
      };
      const found = await sweep(
        firstRun,
        null,
        visits(unseeded).filter((visit) => visit.firstRun),
        [],
      );
      expect(found).toEqual([]);
    },
    120_000,
  );

  test.skipIf(!browserInstalled)(
    "every route of the app the layout table sweeps",
    async () => {
      const { cookieValue, all } = await seeded();
      const found = [
        ...(await sweep(
          origin,
          null,
          all.filter((visit) => visit.signedOut),
          [],
        )),
        ...(await sweep(
          origin,
          cookieValue,
          all.filter((visit) => !visit.signedOut && !visit.firstRun),
          [],
        )),
      ];
      expect(found).toEqual([]);
    },
    600_000,
  );

  test.skipIf(!browserInstalled)(
    "a review with a 200 character name clips nothing: rows, cards, the Gantt, Today's lists and the panel",
    async () => {
      const { cookie, cookieValue } = await seeded();
      await dropReviewLabel();
      const long = await createHuman({
        email: "longo@example.com",
        handle: "longo",
        name: REVIEW_LONG_NAME,
      });
      const longCookie = await sessionCookieFor(long);
      const me = (await call(cookie, "/api/v1/me")) as { user: { id: string } };
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
      }).format(new Date());
      const project = await post(cookie, "/api/v1/projects", {
        title: "Operations and finance",
      });
      const label = await post(cookie, "/api/v1/labels", {
        title: REVIEW_LABEL,
      });
      // NOTE: a row with everything a row carries, so the mark competes for the strip.
      const mine = await post(cookie, "/api/v1/tasks", {
        title:
          "Close the month, reconcile every account and send the report to the board before Friday",
        projectId: project.id,
        assigneeIds: [me.user.id],
        dueAt: today,
        priority: 3,
        labelIds: [label.id],
      });
      await post(cookie, `/api/v1/tasks/${mine.id}/comments`, {
        body: "Done.",
      });
      await post(cookie, `/api/v1/tasks/${mine.id}/review`, {
        approverId: long.id.toString(),
      });
      // NOTE: and one with a name of an everyday length (the verifier on #380, s2: a Kanban card cut
      // "Em aprovação com Carla desde hoje" short).
      const carla = await createHuman({
        email: "carla.layout@example.com",
        handle: "carla-layout",
        name: "Carla",
      });
      const plain = await post(cookie, "/api/v1/tasks", {
        title: "Review the onboarding copy",
        projectId: project.id,
        assigneeIds: [me.user.id],
        dueAt: today,
      });
      await post(cookie, `/api/v1/tasks/${plain.id}/review`, {
        approverId: carla.id.toString(),
      });
      // NOTE: and one the long name asked ME for: the panel says "asked by <name>".
      const theirs = await post(longCookie, "/api/v1/tasks", {
        title:
          "Sign the supplier contract after legal reads the indemnity and the renewal clauses once more",
        projectId: project.id,
        assigneeIds: [long.id.toString()],
        dueAt: today,
      });
      // NOTE: with a note, rendered as markdown under the sentence since #298, a link included, so
      // the panel holds the sentence, the 200 character name and the note together.
      await post(longCookie, `/api/v1/tasks/${theirs.id}/review`, {
        approverId: me.user.id,
        note: "Confere **a cláusula 7** e o anexo em https://example.com/contratos/fornecedor/2026/renovacao-e-indenizacao-versao-final-revisada antes de aprovar.",
      });
      const context = await browser.newContext({
        viewport: { width: REVIEW_WIDTHS[0] ?? 1440, height: 860 },
      });
      await context.addCookies([
        { name: "projects_auth_token", value: cookieValue, url: origin },
      ]);
      await context.route(
        (url) => url.origin !== new URL(origin).origin,
        (route) => route.abort(),
      );
      const page = await context.newPage();
      const found: string[] = [];
      // NOTE: each page, how many marks and review sections it must show, and what to open first.
      const pages: Array<{
        name: string;
        path: string;
        marks: number;
        sections: number;
        sweep?: boolean;
        // NOTE: a Kanban board: every mark is a card's, drawn whole.
        cards?: boolean;
        open?: () => Promise<unknown>;
      }> = [
        {
          name: "My tasks, list",
          path: "/minhas",
          marks: 1,
          sections: 0,
        },
        {
          name: "My tasks, Kanban",
          // NOTE: by date, where both cards are in Today, the first column: since
          // fazer-ai/projects#737 the Kanban opens by status, which puts them in the second, past
          // a phone's width, and this measures the cards, not the grouping.
          path: "/minhas?layout=kanban&group=due",
          marks: 2,
          sections: 0,
          sweep: true,
          cards: true,
        },
        {
          name: "My tasks, Gantt",
          path: "/minhas?layout=gantt",
          marks: 1,
          sections: 0,
        },
        {
          name: "the project, list",
          path: `/p/${project.id}`,
          marks: 2,
          sections: 0,
          sweep: true,
        },
        {
          name: "Today's two review lists",
          path: "/minhas/hoje",
          marks: 2,
          sections: 0,
          open: () =>
            page
              .locator('[data-review-queue="others"]')
              .getByRole("button", { expanded: false })
              .click(),
        },
        // NOTE: fazer-ai/projects#259: the same two lists with a page to themselves.
        {
          name: "Reviews, waiting on me",
          path: "/revisoes",
          marks: 1,
          sections: 0,
        },
        {
          name: "Reviews, waiting on others",
          path: "/revisoes/outros",
          marks: 1,
          sections: 0,
          sweep: true,
        },
        {
          name: "the panel of a task with the long name",
          path: `/t/${mine.id}`,
          marks: 0,
          sections: 1,
        },
        {
          name: "the panel of a task the long name asked for",
          path: `/t/${theirs.id}`,
          marks: 0,
          sections: 1,
        },
      ];
      try {
        // NOTE: and in the comfortable density too, on the crowded pages (Codex r5 on #380): its
        // `--spacing` is larger, so a chip floor written in rem instead of in spacing steps let the
        // padding eat into the name's 5ch.
        for (const density of ["compact", "comfortable"] as const) {
          await page.goto(`${origin}/minhas`);
          await page.evaluate(
            (value) => localStorage.setItem("@app:density", value),
            density,
          );
          for (const width of [...REVIEW_WIDTHS, ...REVIEW_SWEEP]) {
            await page.setViewportSize({ width, height: 860 });
            for (const visit of pages) {
              if (!REVIEW_WIDTHS.includes(width) && !visit.sweep) continue;
              if (density === "comfortable" && !visit.sweep) continue;
              await page.goto(`${origin}${visit.path}`);
              if (visit.sections > 0) await taskPanelLoaded(page);
              await page.waitForLoadState("networkidle");
              await visit.open?.();
              await page
                .locator(
                  visit.sections > 0
                    ? "[data-review-section]"
                    : "[data-review]",
                )
                .first()
                .waitFor({ state: "attached" });
              await page.evaluate(
                () =>
                  new Promise((resolve) =>
                    requestAnimationFrame(() => requestAnimationFrame(resolve)),
                  ),
              );
              await page.waitForFunction(() =>
                document
                  .getAnimations()
                  .every((animation) => animation.playState !== "running"),
              );
              const reading = await page.evaluate(readReviewMarks);
              const where = `${visit.name} @${width}px (${density})`;
              if (reading.marks < visit.marks) {
                found.push(
                  `${where}: ${reading.marks} marks, not ${visit.marks}`,
                );
              }
              if (visit.cards && reading.wrapped < reading.onBoard) {
                found.push(
                  `${where}: ${reading.onBoard - reading.wrapped} of ${reading.onBoard} card marks are cut to one line`,
                );
              }
              if (reading.sections < visit.sections) {
                found.push(`${where}: no review section`);
              }
              for (const problem of reading.problems) {
                found.push(`${where}: ${problem}`);
              }
              for (const hit of await occlusions(page)) {
                found.push(`${where}: ${hit}`);
              }
              if (visit.sweep && !visit.cards) {
                for (const problem of await page.evaluate(squeezedMarks)) {
                  found.push(`${where}: ${problem}`);
                }
              }
            }
          }
        }
      } finally {
        await context.close();
        await dropReviewLabel();
      }
      expect(found).toEqual([]);
    },
    240_000,
  );

  // NOTE: fazer-ai/projects#1292. Filtered down to one row, the picker fits the 140px under its
  // trigger and moves there. A cap of exactly that room kept it there, one row tall, once the search
  // was cleared.
  test.skipIf(!browserInstalled)(
    "a picker near the bottom edge gets its height back when its search is cleared",
    async () => {
      const { cookieValue, taskId } = await seededTask();
      const context = await browser.newContext({
        viewport: { width: 1280, height: 860 },
      });
      try {
        await context.addCookies([
          { name: "projects_auth_token", value: cookieValue, url: origin },
        ]);
        const page = await context.newPage();
        await page.goto(`${origin}/t/${taskId}`);
        await taskPanelLoaded(page, taskId);
        const trigger = page
          .getByRole("dialog")
          .getByRole("button", { name: "Label", exact: true });
        await trigger.waitFor({ timeout: 15_000 });
        await page.waitForLoadState("networkidle");
        const box = await trigger.boundingBox();
        if (!box) throw new Error("the Label button has no box");
        await page.setViewportSize({
          width: 1280,
          height: Math.ceil(box.y + box.height + 140),
        });
        await trigger.click();
        const picker = page.locator(
          "[data-radix-popper-content-wrapper] [aria-label='Labels'][role='dialog']",
        );
        const options = picker.getByRole("option");
        const search = picker.getByRole("combobox");
        let opened: Awaited<ReturnType<typeof picker.boundingBox>> = null;
        let below = false;
        // NOTE: a first load over 300ms, on a slow machine, makes the picker keep its height until
        // it closes, on purpose. It is then opened again, so the case is about the search alone.
        for (let attempt = 0; attempt < 5 && !below; attempt++) {
          if (attempt > 0) {
            await trigger.click();
            await picker.waitFor({ state: "detached", timeout: 15_000 });
            await trigger.click();
          }
          await options.nth(29).waitFor({ timeout: 15_000 });
          await page.waitForTimeout(300);
          opened = await picker.boundingBox();
          // NOTE: a name no label has (they are kept between runs) leaves only the offer to create it.
          await search.fill("nothing like it");
          await options.nth(1).waitFor({ state: "detached", timeout: 15_000 });
          await page.waitForTimeout(500);
          below = ((await picker.boundingBox())?.y ?? 0) > box.y;
        }
        expect(below).toBe(true);
        await search.fill("");
        await options.nth(29).waitFor({ timeout: 15_000 });
        await page.waitForTimeout(300);
        expect(await picker.boundingBox()).toEqual(opened);
      } finally {
        await context.close();
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#1480. On a very short window (a high zoom) the notice of what was created
  // left the list 8px, padding only, and nothing scrolled to the options.
  test.skipIf(!browserInstalled)(
    "the link picker's options are in reach on a very short window, under the notice of what it created",
    async () => {
      const { cookieValue, taskId } = await seededTask();
      for (const title of ["Second", "Third"])
        await post(`projects_auth_token=${cookieValue}`, "/api/v1/tasks", {
          title,
        });
      const found: string[] = [];
      for (const [width, height] of [
        [640, 200],
        [320, 160],
      ] as const) {
        const context = await browser.newContext({
          viewport: { width, height },
          locale: "en",
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          const page = await context.newPage();
          await page.goto(`${origin}/t/${taskId}`);
          await page
            .getByRole("tab", { name: /^Links/ })
            .click({ timeout: 30_000 });
          await page.waitForLoadState("networkidle");
          await page.getByRole("button", { name: "Add link" }).click();
          const picker = page.locator("[data-radix-popper-content-wrapper]");
          const search = picker.getByRole("combobox");
          await search.fill(
            `A title long enough for three lines ${width} `.repeat(3),
          );
          await picker.getByRole("option", { name: /^Create task/ }).waitFor();
          await page.waitForTimeout(300);
          await search.press("ArrowUp");
          await search.press("Enter");
          await picker.getByText(/was created and linked/).waitFor();
          await picker.getByRole("option", { name: /Second/ }).waitFor();
          await page.waitForLoadState("networkidle");
          // NOTE: the last option, which goes to the end of the list, and the one above it, which goes to
          // the nearest edge.
          for (const row of ["last", "one above"]) {
            await search.press("ArrowUp");
            await page.waitForTimeout(200);
            const seen = await picker.evaluate((wrapper) => {
              const box = (
                wrapper.firstElementChild as Element
              ).getBoundingClientRect();
              const input = wrapper.querySelector("input") as HTMLInputElement;
              const option = document
                .getElementById(
                  input.getAttribute("aria-activedescendant") as string,
                )
                ?.getBoundingClientRect();
              const list = (
                wrapper.querySelector("[role=listbox]") as Element
              ).getBoundingClientRect();
              const top = Math.max(option?.top ?? 0, list.top, box.top, 0);
              const bottom = Math.min(
                option?.bottom ?? 0,
                list.bottom,
                box.bottom,
                window.innerHeight,
              );
              return {
                option: Math.round(bottom - top),
                above: Math.round(
                  (option?.top ?? 0) - Math.max(list.top, box.top),
                ),
                below: Math.round(
                  Math.min(list.bottom, box.bottom) - (option?.bottom ?? 0),
                ),
              };
            });
            if (seen.option < 20)
              found.push(
                `${width}x${height}, ${row}: ${seen.option}px of the option in sight`,
              );
            if (seen.above < 4 || seen.below < 4)
              found.push(
                `${width}x${height}, ${row}: the option is ${seen.above}px from the top edge and ${seen.below}px from the bottom one`,
              );
          }
        } finally {
          await context.close();
        }
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#237, on the screen the product owner reported it from. The picker in
  // the task panel (a modal dialog) must scroll its list with the wheel and follow the arrows, and,
  // opened near the bottom edge where it is placed above the trigger, keep one size from its first
  // painted frame to its last: the box used to be drawn while loading (one line tall) and grow into
  // the list, and to collapse back into the loading line as it faded out, so its top edge jumped by
  // the whole list (396 -> 178 px at 1280x560). The labels answer late on purpose, as they do on a
  // real network: 150ms, under the picker's wait before it shows a loading state, and 600ms, over
  // it, also with an answer of two labels and of none, which must keep the height the loading rows
  // showed (Codex r2 on #241). While it waits, the hidden box must let a click through to what is
  // under it. Each frame is read after it was painted.
  test.skipIf(!browserInstalled)(
    "the label picker in the task panel scrolls, and opens and closes near the bottom edge at one size",
    async () => {
      const { cookieValue, taskId } = await seededTask();
      const context = await browser.newContext();
      await context.addCookies([
        { name: "projects_auth_token", value: cookieValue, url: origin },
      ]);
      let late = 0;
      let keep: number | undefined;
      await context.route("**/api/v1/labels", async (route) => {
        const response = await route.fetch();
        const body = (await response.json()) as { data: unknown[] };
        await Bun.sleep(late);
        await route.fulfill({
          response,
          json:
            keep === undefined
              ? body
              : { ...body, data: body.data.slice(0, keep) },
        });
      });
      const page = await context.newPage();
      await throttleCpu(context, page);
      const found: string[] = [];
      try {
        for (const [width, lateBy, kept] of [
          [1280, 150, undefined],
          [390, 150, undefined],
          [1280, 600, undefined],
          [390, 600, undefined],
          [1280, 600, 2],
          [390, 600, 0],
        ] as const) {
          late = lateBy;
          keep = kept;
          const phase = `@${width}px late ${lateBy}ms${kept === undefined ? "" : ` with ${kept} labels`}`;
          await page.setViewportSize({ width, height: 860 });
          await page.goto(`${origin}/t/${taskId}`);
          await taskPanelLoaded(page, taskId);
          const trigger = page
            .getByRole("dialog")
            .getByRole("button", { name: "Label", exact: true });
          await trigger.waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          const box = await trigger.boundingBox();
          if (!box) throw new Error("the Label button has no box");
          // NOTE: room for 60px under the trigger, far less than the list's 16rem.
          await page.setViewportSize({
            width,
            height: Math.ceil(box.y + box.height + 60),
          });
          await page.evaluate(() => {
            const w = window as unknown as { __frames: unknown[] };
            w.__frames = [];
            const channel = new MessageChannel();
            channel.port1.onmessage = () => {
              const content = document.querySelector(
                "[data-radix-popper-content-wrapper] [aria-label='Labels'][role='dialog']",
              );
              if (!content) return;
              const rect = content.getBoundingClientRect();
              w.__frames.push({
                top: Math.round(rect.top),
                height: Math.round(rect.height),
                opacity: Number(getComputedStyle(content).opacity),
                options: content.querySelectorAll("[role='option']").length,
              });
            };
            const tick = () => {
              channel.port2.postMessage(0);
              requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
          });
          const frames = async () =>
            (await page.evaluate(
              () => (window as unknown as { __frames: unknown[] }).__frames,
            )) as {
              top: number;
              height: number;
              opacity: number;
              options: number;
            }[];
          // NOTE: an opening may show the loading rows before the list, but only at the list's own
          // place and size (`top/height`); a closing must fade out exactly what was open, rows
          // included (`top/height/options`), not a box emptied back into its loading state.
          const steady = (
            label: string,
            list: Awaited<ReturnType<typeof frames>>,
            from?: Awaited<ReturnType<typeof frames>>[number],
          ) => {
            const painted = list.filter((frame) => frame.opacity > 0.01);
            if (painted.length === 0) found.push(`${label}: never painted`);
            const shape = (f: (typeof painted)[number]) =>
              from
                ? `${f.top}/${f.height}/${f.options}`
                : `${f.top}/${f.height}`;
            const shapes = new Set([
              ...(from ? [shape(from)] : []),
              ...painted.map(shape),
            ]);
            if (shapes.size > 1) {
              found.push(`${label}: painted as ${[...shapes].join(", ")}`);
            }
            return painted.at(-1);
          };

          await trigger.click();
          if (lateBy > 300) {
            // NOTE: still waiting for the labels, so nothing is shown: a real button placed in the
            // panel under the hidden picker's footprint must get the click (Codex r3 on #241: the
            // popper wrapper Radix puts around the box caught it). The click lands outside the
            // picker, so it also closes it, and the picker is opened again for the rest.
            const placed = await trigger.evaluate(
              (el) =>
                new Promise<{ x: number; y: number } | string>((resolve) => {
                  requestAnimationFrame(() => {
                    const content = document.querySelector(
                      "[data-radix-popper-content-wrapper] [aria-label='Labels'][role='dialog']",
                    );
                    if (!content) return resolve("no box");
                    if (content.getAttribute("data-ready") !== "false") {
                      return resolve("already shown");
                    }
                    const rect = content.getBoundingClientRect();
                    const x = Math.round(rect.left + rect.width / 2);
                    const y = Math.round(rect.top + rect.height / 2);
                    const under = document.createElement("button");
                    under.type = "button";
                    under.textContent = "under";
                    under.id = "under-the-picker";
                    under.dataset.clicks = "0";
                    under.style.cssText = `position:fixed;left:${x - 20}px;top:${y - 20}px;width:40px;height:40px;z-index:0`;
                    under.addEventListener("click", () => {
                      under.dataset.clicks = String(
                        Number(under.dataset.clicks) + 1,
                      );
                    });
                    el.closest("[role='dialog']")?.appendChild(under);
                    resolve({ x, y });
                  });
                }),
            );
            if (typeof placed === "string") {
              found.push(`${phase}: could not test the hidden box (${placed})`);
            } else {
              await page.mouse.click(placed.x, placed.y);
              const clicks = await page
                .locator("#under-the-picker")
                .evaluate((el) => Number((el as HTMLElement).dataset.clicks));
              if (clicks !== 1) {
                found.push(
                  `${phase}: a click over the hidden picker did not reach the button under it`,
                );
              }
            }
            await page.evaluate(() =>
              document.getElementById("under-the-picker")?.remove(),
            );
            if ((await trigger.getAttribute("aria-expanded")) === "true") {
              await page
                .getByRole("combobox", { name: "Labels" })
                .press("Escape");
            }
            await page.waitForFunction(
              () =>
                !document.querySelector(
                  "[data-radix-popper-content-wrapper] [aria-label='Labels']",
                ),
            );
            await page.evaluate(() => {
              (window as unknown as { __frames: unknown[] }).__frames = [];
            });
            await trigger.click();
          }
          const list = page.getByRole("listbox", { name: "Labels" });
          await page.waitForFunction(
            (want) =>
              document.querySelector("[role='listbox'][aria-busy='false']") &&
              document.querySelectorAll("[role='listbox'] [role='option']")
                .length >= want,
            kept ?? 30,
          );
          await page.waitForTimeout(400);
          const opened = steady(`open ${phase}`, await frames());

          const listBox = await list.boundingBox();
          if (!listBox) throw new Error("the list has no box");
          if (listBox.y + listBox.height > box.y) {
            found.push(`${phase}: the list did not open above the trigger`);
          }
          const input = page.getByRole("combobox", { name: "Labels" });
          if (kept === undefined) {
            await page.mouse.move(
              listBox.x + listBox.width / 2,
              listBox.y + listBox.height / 2,
            );
            await page.mouse.wheel(0, 300);
            await page.waitForTimeout(300);
            const wheeled = await list.evaluate((el) => el.scrollTop);
            if (wheeled === 0) found.push(`${phase}: the wheel did not scroll`);

            // NOTE: the pointer stays where the wheel left it, over the list, through every key
            // below: a row the keys scroll under a resting pointer must not take the active option
            // (#246). Each arrow moves it exactly one step, wrapping at both ends.
            const activeIndex = () =>
              list.evaluate((el) => {
                const id = document
                  .querySelector(`[aria-controls="${CSS.escape(el.id)}"]`)
                  ?.getAttribute("aria-activedescendant");
                return Number(id?.split("-").at(-1));
              });
            const total = await list.evaluate(
              (el) => el.querySelectorAll("[role='option']").length,
            );
            const steps: string[] = [];
            const press = async (key: "ArrowDown" | "ArrowUp") => {
              const from = await activeIndex();
              await input.press(key);
              const to = await activeIndex();
              const want =
                key === "ArrowDown"
                  ? (from + 1) % total
                  : (from - 1 + total) % total;
              if (to !== want) steps.push(`${key} ${from} -> ${to}`);
            };
            await list.evaluate((el) => {
              el.scrollTop = 0;
            });
            const start = await activeIndex();
            for (let i = 0; i < 20; i++) await press("ArrowDown");
            const inView = await list.evaluate((el) => {
              const id = document
                .querySelector(`[aria-controls="${CSS.escape(el.id)}"]`)
                ?.getAttribute("aria-activedescendant");
              const active = id ? document.getElementById(id) : null;
              if (!active) return false;
              const outer = el.getBoundingClientRect();
              const inner = active.getBoundingClientRect();
              return (
                inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1
              );
            });
            if (!inView) {
              found.push(
                `${phase}: the active option is out of the list's view`,
              );
            }
            // NOTE: back at either end the list is flush with that end, its padding included: a
            // `nearest` scroll stopped 4px short of the top (the holdout on #241). The arrows wrap,
            // so the last option is one ArrowUp from the first, and the first one ArrowDown back.
            const edges: string[] = [];
            const scrollOf = () =>
              list.evaluate((el) => ({
                top: el.scrollTop,
                max: el.scrollHeight - el.clientHeight,
              }));
            for (let i = 0; i < start + 20; i++) await press("ArrowUp");
            let at = await scrollOf();
            if ((await activeIndex()) !== 0 || at.top !== 0)
              edges.push(`first after ArrowUp: ${at.top}`);
            await press("ArrowUp");
            at = await scrollOf();
            if (Math.abs(at.top - at.max) > 1)
              edges.push(`last after wrapping up: ${at.top} of ${at.max}`);
            await press("ArrowDown");
            at = await scrollOf();
            if (at.top !== 0)
              edges.push(`first after wrapping down: ${at.top}`);
            if (edges.length > 0) {
              found.push(
                `${phase}: not flush at the ends (${edges.join("; ")})`,
              );
            }
            if (steps.length > 0) {
              found.push(
                `${phase}: an arrow under a resting pointer did not move one step (${steps.slice(0, 4).join("; ")}${steps.length > 4 ? `; ${steps.length - 4} more` : ""})`,
              );
            }

            // NOTE: and moving the pointer still highlights the row it moves onto.
            const target = list.locator("[role='option']").nth(2);
            const rowBox = await target.boundingBox();
            if (rowBox) {
              await page.mouse.move(
                rowBox.x + rowBox.width / 2,
                rowBox.y + rowBox.height / 2,
                { steps: 3 },
              );
              const hovered = await target.getAttribute("id");
              const activeId = await input.getAttribute(
                "aria-activedescendant",
              );
              if (activeId !== hovered) {
                found.push(
                  `${phase}: moving the pointer onto a row did not highlight it`,
                );
              }
            }
          }

          await page.evaluate(() => {
            (window as unknown as { __frames: unknown[] }).__frames = [];
          });
          await input.press("Escape");
          await page.waitForTimeout(600);
          steady(`close ${phase}`, await frames(), opened);
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    // NOTE: a ceiling on a hang, not a budget (#316): under LAYOUT_CPU_THROTTLE=8 the test took 48 to
    // 91 s alone and up to 120.5 s beside other runs, which 120 s cut off twice in 10 (#615).
    300_000,
  );

  // NOTE: fazer-ai/projects#456. A long title in the task panel wraps where it is read (the field is
  // as tall as its text, with nothing hidden behind an inner scroll or past the panel's edge), a
  // short one stays one line, and the height follows the panel's width when it changes.
  test.skipIf(!browserInstalled)(
    "a long task title wraps in the panel at every width and is as tall as its text",
    async () => {
      const bia = await createHuman({
        email: "bia@example.com",
        handle: "bia",
        name: "Bia",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(bia);
      const long = Array.from({ length: 24 }, (_, i) => `palavra${i}`).join(
        " ",
      );
      const longTask = await post(cookie, "/api/v1/tasks", { title: long });
      const shortTask = await post(cookie, "/api/v1/tasks", { title: "Curto" });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      const page = await context.newPage();
      const measure = () =>
        page.evaluate(() => {
          const field = document.querySelector(
            "[role='dialog'] textarea[aria-label='Title']",
          ) as HTMLTextAreaElement | null;
          if (!field) return null;
          const style = getComputedStyle(field);
          return {
            value: field.value,
            height: field.getBoundingClientRect().height,
            line: Number.parseFloat(style.lineHeight),
            hiddenBelow: field.scrollHeight - field.clientHeight,
            hiddenAside: field.scrollWidth - field.clientWidth,
            pageAside:
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          };
        });
      try {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${origin}/t/${shortTask.id}`);
        await taskPanelLoaded(page, shortTask.id);
        const short = await measure();
        expect(short?.value).toBe("Curto");
        expect(short && short.height < short.line * 2).toBe(true);

        const heights: number[] = [];
        for (const width of [1280, 390, 1280]) {
          await page.setViewportSize({ width, height: 844 });
          if (heights.length === 0) {
            await page.goto(`${origin}/t/${longTask.id}`);
            await taskPanelLoaded(page, longTask.id);
          }
          await page.waitForFunction(
            () => {
              const field = document.querySelector(
                "[role='dialog'] textarea[aria-label='Title']",
              ) as HTMLTextAreaElement | null;
              return !!field && field.scrollHeight <= field.clientHeight;
            },
            undefined,
            { timeout: 5_000 },
          );
          const read = await measure();
          if (!read) throw new Error(`no title field @${width}px`);
          expect(`@${width}px ${read.value}`).toBe(`@${width}px ${long}`);
          expect(`@${width}px hidden below ${read.hiddenBelow}`).toBe(
            `@${width}px hidden below 0`,
          );
          expect(read.hiddenAside).toBeLessThanOrEqual(0);
          expect(read.pageAside).toBeLessThanOrEqual(0);
          expect(read.height).toBeGreaterThan(read.line * 1.5);
          heights.push(read.height);
        }
        const [wide, narrow, wideAgain] = heights as [number, number, number];
        expect(narrow).toBeGreaterThan(wide);
        expect(Math.abs(wideAgain - wide)).toBeLessThanOrEqual(1);
      } finally {
        await context.close();
      }
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#1258. The title is a field edited in place, with a border that shows on
  // hover and focus. Its first character sits on the panel's left edge, where the blocks below it
  // start, and the field's border reaches out past that edge instead: short, long (wrapped) and done
  // (struck through) titles, on a desktop and a phone, hovered and focused, with nothing clipped and
  // no sideways scroll.
  test.skipIf(!browserInstalled)(
    "the task title's first character lines up with the panel's blocks, and its border reaches past them",
    async () => {
      const lia = await createHuman({
        email: "lia@example.com",
        handle: "lia",
        name: "Lia",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(lia);
      const long = Array.from({ length: 24 }, (_, i) => `palavra${i}`).join(
        " ",
      );
      const tasks = {
        short: await post(cookie, "/api/v1/tasks", { title: "Curto" }),
        long: await post(cookie, "/api/v1/tasks", { title: long }),
        done: await post(cookie, "/api/v1/tasks", { title: "Feita" }),
      };
      await post(cookie, `/api/v1/tasks/${tasks.done.id}/complete`, {});
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      const page = await context.newPage();
      const measure = () =>
        page.evaluate(() => {
          const field = document.querySelector(
            "[role='dialog'] textarea[aria-label='Title']",
          ) as HTMLTextAreaElement | null;
          const description = document.querySelector(
            "[role='dialog'] [data-description]",
          );
          if (!field || !description) return null;
          const style = getComputedStyle(field);
          const box = field.getBoundingClientRect();
          // NOTE: a textarea's text starts at its content box, past the border and the padding.
          const text =
            box.left +
            Number.parseFloat(style.borderLeftWidth) +
            Number.parseFloat(style.paddingLeft);
          let scroller: HTMLElement | null = field.parentElement;
          while (scroller) {
            const overflow = getComputedStyle(scroller).overflowX;
            if (overflow !== "visible") break;
            scroller = scroller.parentElement;
          }
          const clip = scroller?.getBoundingClientRect();
          return {
            text,
            block: description.getBoundingClientRect().left,
            border: box.left,
            borderRight: box.right,
            blockRight: description.getBoundingClientRect().right,
            clipped:
              !!clip &&
              (box.left < clip.left - 0.5 || box.right > clip.right + 0.5),
            scrollerAside: scroller
              ? scroller.scrollWidth - scroller.clientWidth
              : 0,
            pageAside:
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          };
        });
      const found: string[] = [];
      try {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 844 });
          for (const [name, task] of Object.entries(tasks)) {
            await page.goto(`${origin}/t/${task.id}`);
            await taskPanelLoaded(page, task.id);
            const field = page.locator(
              "[role='dialog'] textarea[aria-label='Title']",
            );
            for (const state of ["at rest", "hovered", "focused"] as const) {
              if (state === "hovered") await field.hover();
              if (state === "focused") await field.focus();
              const read = await measure();
              const at = `@${width}px ${name} ${state}`;
              if (!read) {
                found.push(`${at}: no title field or description`);
                continue;
              }
              if (Math.abs(read.text - read.block) > 0.5)
                found.push(
                  `${at}: first character at ${read.text.toFixed(1)}, blocks at ${read.block.toFixed(1)}`,
                );
              if (read.border >= read.block)
                found.push(
                  `${at}: the field's border does not reach past the blocks`,
                );
              if (read.borderRight <= read.blockRight)
                found.push(
                  `${at}: the field's right border stops inside the blocks`,
                );
              if (read.clipped)
                found.push(`${at}: the field's border is clipped`);
              if (read.scrollerAside > 0 || read.pageAside > 0)
                found.push(
                  `${at}: sideways scroll (panel ${read.scrollerAside}, page ${read.pageAside})`,
                );
            }
            await page.mouse.move(0, 0);
          }
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#243. The bell's panel loads its list when it opens, and was drawn with
  // the loading rows (345px tall) before shrinking into the list (146px for one notification) or
  // growing into a long one. It must keep one size from its first painted frame to its last, with
  // no notification, one and a full panel, at both widths, with an answer under the 300ms wait
  // before loading shows (150ms) and one over it (600ms). Each frame is read after it was painted.
  test.skipIf(!browserInstalled)(
    "the notification bell's panel opens and closes at one size, however long and late its answer",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      let late = 0;
      let count = 0;
      const item = (i: number) => ({
        id: String(i),
        kind: "mention",
        actor: { id: "2", handle: "bruno", name: "Bruno", kind: "HUMAN" },
        entityType: "TASK",
        entityId: String(500 + i),
        path: `/t/${500 + i}`,
        task: { id: String(500 + i), title: `Task ${i}` },
        project: { id: "9", title: "Clients" },
        excerpt: null,
        dueAt: null,
        readAt: null,
        archivedAt: null,
        createdAt: new Date().toISOString(),
      });
      await context.route(
        (url) => url.pathname === "/api/v1/notifications/counts",
        (route) => route.fulfill({ json: { unread: count } }),
      );
      await context.route(
        (url) => url.pathname === "/api/v1/notifications",
        async (route) => {
          await Bun.sleep(late);
          await route.fulfill({
            json: {
              data: Array.from({ length: count }, (_, i) => item(i + 1)),
              total: count,
              unread: count,
              limit: 8,
              offset: 0,
            },
          });
        },
      );
      await readBeforePaint(context);
      const page = await context.newPage();
      await throttleCpu(context, page);
      const found: string[] = [];
      try {
        for (const width of [1280, 390]) {
          for (const lateBy of [150, 600]) {
            for (const many of [0, 1, 8]) {
              late = lateBy;
              count = many;
              const phase = `@${width}px late ${lateBy}ms with ${many}`;
              await page.setViewportSize({ width, height: 860 });
              await page.goto(`${origin}/minhas`);
              const bell = page.getByRole("button", { name: /^Inbox/ });
              await bell.waitFor({ timeout: 15_000 });
              await page.waitForLoadState("networkidle");
              await page.evaluate(() => {
                const w = window as unknown as { __frames: unknown[] };
                w.__frames = [];
                (window as unknown as BeforePaint).__beforePaint(() => {
                  const content = document.querySelector(
                    "[data-radix-popper-content-wrapper] [aria-label='Inbox'][role='dialog']",
                  );
                  if (!content) return;
                  const rect = content.getBoundingClientRect();
                  w.__frames.push({
                    top: Math.round(rect.top),
                    height: Math.round(rect.height),
                    opacity: Number(getComputedStyle(content).opacity),
                    items: content.querySelectorAll("li").length,
                  });
                });
              });
              const frames = async () =>
                (await page.evaluate(
                  () => (window as unknown as { __frames: unknown[] }).__frames,
                )) as {
                  top: number;
                  height: number;
                  opacity: number;
                  items: number;
                }[];
              const steady = (
                label: string,
                list: Awaited<ReturnType<typeof frames>>,
                from?: Awaited<ReturnType<typeof frames>>[number],
              ) => {
                const painted = list.filter((frame) => frame.opacity > 0.01);
                if (painted.length === 0) found.push(`${label}: never painted`);
                const shape = (f: (typeof painted)[number]) =>
                  from
                    ? `${f.top}/${f.height}/${f.items}`
                    : `${f.top}/${f.height}`;
                const shapes = new Set([
                  ...(from ? [shape(from)] : []),
                  ...painted.map(shape),
                ]);
                if (shapes.size > 1) {
                  found.push(`${label}: painted as ${[...shapes].join(", ")}`);
                }
                return painted.at(-1);
              };

              await bell.click();
              await page.waitForFunction((want) => {
                const content = document.querySelector(
                  "[data-radix-popper-content-wrapper] [aria-label='Inbox'][role='dialog']",
                );
                return (
                  !!content &&
                  content.getAttribute("data-ready") !== "false" &&
                  !content.querySelector("[role='status']") &&
                  (want === 0
                    ? !!content.textContent?.includes("Nothing here")
                    : content.querySelectorAll("li").length === want)
                );
              }, many);
              await page.waitForTimeout(400);
              const opened = steady(`open ${phase}`, await frames());
              await page.evaluate(() => {
                (window as unknown as { __frames: unknown[] }).__frames = [];
              });
              await page.keyboard.press("Escape");
              await page.waitForTimeout(600);
              steady(`close ${phase}`, await frames(), opened);
            }
          }
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    180_000,
  );

  // NOTE: Codex r1 on #247. Being shown is a latch of the opening. A retry after a failed first
  // answer must not take the panel off the screen while it loads again (it went transparent until
  // the answer), and a panel closed before its answer landed must not appear while it fades out
  // (the late answer took its `opacity-0` away mid-exit). Each frame is read after it was painted.
  test.skipIf(!browserInstalled)(
    "the notification bell's panel stays on screen and at its size through a retry, sends one request per retry, and one closed before its answer never shows",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      const one = {
        data: [
          {
            id: "1",
            kind: "mention",
            actor: { id: "2", handle: "bruno", name: "Bruno", kind: "HUMAN" },
            entityType: "TASK",
            entityId: "501",
            path: "/t/501",
            task: { id: "501", title: "Task 1" },
            project: { id: "9", title: "Clients" },
            excerpt: null,
            dueAt: null,
            readAt: null,
            archivedAt: null,
            createdAt: new Date().toISOString(),
          },
        ],
        total: 1,
        unread: 1,
        limit: 8,
        offset: 0,
      };
      let mode: "fail-then-late" | "held" = "fail-then-late";
      let calls = 0;
      // NOTE: fazer-ai/projects#615. Every read of the list fails until Retry is pressed, not only
      // the first: the app reads the open panel again on its own (the socket's open, a focus), and
      // at 8x CPU throttling the page was still booting when the bell was clicked, so its socket
      // opened after the failed read and the round it runs read the list again, 140ms later, and
      // drew it (10 runs in 10 never showed Retry). What a retry sends is counted from the press.
      let retryPressed = false;
      let release: () => void = () => {};
      await context.route(
        (url) => url.pathname === "/api/v1/notifications/counts",
        (route) => route.fulfill({ json: { unread: 1 } }),
      );
      await context.route(
        (url) => url.pathname === "/api/v1/notifications",
        async (route) => {
          calls++;
          if (mode === "fail-then-late" && !retryPressed) {
            return route.fulfill({ status: 500, json: { error: "boom" } });
          }
          if (mode === "fail-then-late") await Bun.sleep(600);
          else await new Promise<void>((resolve) => (release = resolve));
          await route.fulfill({ json: one });
        },
      );
      const page = await context.newPage();
      await throttleCpu(context, page);
      const found: string[] = [];
      const record = () =>
        page.evaluate(() => {
          const w = window as unknown as { __frames: unknown[] };
          w.__frames = [];
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            const content = document.querySelector(
              "[data-radix-popper-content-wrapper] [aria-label='Inbox'][role='dialog']",
            );
            if (!content) return;
            w.__frames.push({
              opacity: Number(getComputedStyle(content).opacity),
              state: content.getAttribute("data-state"),
              height: Math.round(content.getBoundingClientRect().height),
              items: content.querySelectorAll("li").length,
            });
          };
          const tick = () => {
            channel.port2.postMessage(0);
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      const frames = async () =>
        (await page.evaluate(
          () => (window as unknown as { __frames: unknown[] }).__frames,
        )) as {
          opacity: number;
          state: string;
          height: number;
          items: number;
        }[];
      try {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 860 });
          const bell = page.getByRole("button", { name: /^Inbox/ });

          mode = "fail-then-late";
          retryPressed = false;
          await page.goto(`${origin}/minhas`);
          await bell.waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          await bell.click();
          const retry = page.getByRole("button", { name: "Retry" });
          await retry.waitFor();
          await page.waitForTimeout(400);
          await record();
          // NOTE: Codex r2 on #247: the retry shows its progress at the panel's size, with Retry
          // disabled, so a double click sends one request.
          retryPressed = true;
          calls = 0;
          await retry.dblclick();
          if (!(await retry.isDisabled())) {
            found.push(`@${width}px retry: Retry still enabled while it loads`);
          }
          await page
            .getByRole("button", { name: /Task 1/ })
            .waitFor({ timeout: 15_000 });
          if (calls !== 1) {
            found.push(`@${width}px retry: ${calls} requests for one retry`);
          }
          const retried = await frames();
          const waiting = new Set(
            retried.filter((f) => f.items === 0).map((f) => f.height),
          );
          if (waiting.size > 1) {
            found.push(
              `@${width}px retry: the panel changed size while it loaded (${[...waiting].join(", ")})`,
            );
          }
          const dim = retried.filter((frame) => frame.opacity < 0.99);
          if (retried.length === 0) found.push(`@${width}px retry: no frames`);
          if (dim.length > 0) {
            found.push(
              `@${width}px retry: ${dim.length} of ${retried.length} frames faded, down to ${Math.min(...dim.map((f) => f.opacity))}`,
            );
          }
          await page.keyboard.press("Escape");

          mode = "held";
          await page.goto(`${origin}/minhas`);
          await bell.waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          await record();
          await bell.click();
          await page.waitForFunction(() =>
            document.querySelector(
              "[data-radix-popper-content-wrapper] [aria-label='Inbox'][role='dialog']",
            ),
          );
          await page.keyboard.press("Escape");
          release();
          await page.waitForTimeout(600);
          const painted = (await frames()).filter(
            (frame) => frame.opacity > 0.01,
          );
          if (painted.length > 0) {
            found.push(
              `@${width}px closed before its answer: painted ${painted.length} frames, up to ${Math.max(...painted.map((f) => f.opacity))}`,
            );
          }
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: holdout s8 on #247. The two lists that load as you type, the `@` mentions of a comment and
  // the header's search, showed nothing while an answer was pending: with a 600ms answer, nothing
  // between 300ms and the answer, then the list at once (mentions at about 767ms, search at about
  // 845ms). A request pending past the 300ms wait shows the loading rows, and the list keeps one top
  // and height from its first painted frame through the answer. Each frame is read after it was
  // painted. At 390px the header search opens from its icon (#972), and is measured there too.
  test.skipIf(!browserInstalled)(
    "the mention list and the header search show loading for a slow answer and keep one size through it",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const task = await post(cookie, "/api/v1/tasks", {
        title: "Typeahead target",
      });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      // NOTE: a task's mentions ask its project who sees it (fazer-ai/projects#1126), and the plain search only
      // when that has no answer.
      await context.route(
        (url) => /^\/api\/v1\/(projects\/\d+\/)?people$/.test(url.pathname),
        async (route) => {
          const response = await route.fetch();
          await Bun.sleep(600);
          await route.fulfill({ response });
        },
      );
      await context.route(
        (url) => url.pathname === "/api/v1/tasks/search",
        async (route) => {
          const body = route.request().postDataJSON() as {
            filter?: { field?: string };
          } | null;
          const response = await route.fetch();
          if (body?.filter?.field === "text") await Bun.sleep(600);
          await route.fulfill({ response });
        },
      );
      const page = await context.newPage();
      await throttleCpu(context, page);
      const found: string[] = [];
      const record = (selector: string) =>
        page.evaluate((selector) => {
          const w = window as unknown as { __frames: unknown[] };
          w.__frames = [];
          const t0 = performance.now();
          const channel = new MessageChannel();
          channel.port1.onmessage = () => {
            // NOTE: the header renders the search twice under @xl (the hidden box and the icon's
            // popover, #972), so the list measured is the one on screen.
            const list = [
              ...document.querySelectorAll<HTMLElement>(selector),
            ].find((el) => !el.hidden && el.getBoundingClientRect().height > 0);
            if (!list) return;
            const rect = list.getBoundingClientRect();
            w.__frames.push({
              t: Math.round(performance.now() - t0),
              top: Math.round(rect.top),
              height: Math.round(rect.height),
              loading: !!list.querySelector("[role='status']"),
              options: list.querySelectorAll("[role='option']").length,
            });
          };
          const tick = () => {
            channel.port2.postMessage(0);
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }, selector);
      type Frame = {
        t: number;
        top: number;
        height: number;
        loading: boolean;
        options: number;
      };
      const frames = async () =>
        (await page.evaluate(
          () => (window as unknown as { __frames: unknown[] }).__frames,
        )) as Frame[];
      const judge = (label: string, list: Frame[]) => {
        if (list.length === 0) return found.push(`${label}: never shown`);
        if (!list.some((frame) => frame.loading)) {
          found.push(
            `${label}: no loading state before the answer (first shown at ${list[0]?.t}ms with ${list[0]?.options} options)`,
          );
        }
        if (!list.some((frame) => frame.options > 0)) {
          found.push(`${label}: the answer never showed`);
        }
        const shapes = new Set(list.map((f) => `${f.top}/${f.height}`));
        if (shapes.size > 1) {
          found.push(`${label}: painted as ${[...shapes].join(", ")}`);
        }
      };
      try {
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 860 });
          await page.goto(`${origin}/t/${task.id}`);
          await taskPanelLoaded(page, task.id);
          const comment = page.getByRole("textbox", { name: "New comment" });
          await comment.waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          await comment.click();
          await record("[role='listbox'][aria-label='People to mention']");
          await comment.pressSequentially("oi @ana");
          await page
            .getByRole("option", { name: /Ana @ana/ })
            .first()
            .waitFor({ timeout: 15_000 });
          await page.waitForTimeout(400);
          judge(`mentions @${width}px`, await frames());

          await page.goto(`${origin}/minhas`);
          const search = page.getByRole("combobox", { name: "Search tasks" });
          await page.waitForLoadState("networkidle");
          // NOTE: fazer-ai/projects#972. Under @xl the box lives behind the header's search icon.
          if (width === 390) {
            await page.getByRole("button", { name: "Search tasks" }).click();
          }
          await search.click();
          await record("[role='listbox'][aria-label='Search tasks']");
          await search.pressSequentially("Typeahead");
          await page
            .getByRole("option", { name: /Typeahead target/ })
            .waitFor({ timeout: 15_000 });
          await page.waitForTimeout(400);
          judge(`search @${width}px`, await frames());
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#972. Under @xl of the header (a phone, and a 768px tablet once the sidebar
  // takes its share) the search box was hidden with nothing in its place, and `/` focused a hidden
  // input. At every width the search opens, from the box or from its icon and from `/`, with the
  // focus in the box, and a result opens the task.
  test.skipIf(!browserInstalled)(
    "the header search opens from its icon and from / at every width, and a result opens the task",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const task = await post(cookie, "/api/v1/tasks", {
        title: "Narrow search target",
      });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      const page = await context.newPage();
      const settled = trackRequests(page);
      const found: string[] = [];
      try {
        for (const width of [390, 768, 1280]) {
          for (const how of ["icon", "slash"] as const) {
            const label = `${how} @${width}px`;
            await page.setViewportSize({ width, height: 860 });
            await page.goto(`${origin}/minhas`);
            await page.waitForLoadState("networkidle");
            const box = page.getByRole("combobox", { name: "Search tasks" });
            const icon = page.getByRole("button", { name: "Search tasks" });
            const narrow = !(await box.isVisible());
            if (width === 1280 && narrow) {
              found.push(`${label}: the box is not on screen`);
              continue;
            }
            if (!narrow && (await icon.isVisible())) {
              found.push(`${label}: the icon shows beside the box`);
            }
            if (narrow && !(await icon.isVisible())) {
              found.push(`${label}: neither the box nor its icon is on screen`);
              continue;
            }
            if (how === "icon") await (narrow ? icon : box).click();
            else await page.keyboard.press("/");
            try {
              await box.waitFor({ state: "visible", timeout: 5_000 });
            } catch {
              found.push(`${label}: the box never opened`);
              continue;
            }
            if (!(await box.evaluate((el) => el === document.activeElement))) {
              found.push(`${label}: the box opened without the focus`);
              continue;
            }
            await page.keyboard.type("Narrow search");
            await page
              .getByRole("option", { name: /Narrow search target/ })
              .waitFor({ timeout: 15_000 });
            await page.keyboard.press("Enter");
            await page.waitForURL(new RegExp(`/t/${task.id}$`), {
              timeout: 15_000,
            });
            await taskPanelLoaded(page, task.id);
          }
        }
      } finally {
        await settled();
        await context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#972, Codex r1 on #983. Three things the header search on a phone has to
  // hold besides opening: every control of the header stays on screen with the icon added, in both
  // densities (the lockup beside it pushed the account menu off a 390px screen in the comfortable
  // density); on a short screen the results end inside it, so the last one can be reached; and a
  // header that widens past @xl with the popover open closes it and hands the focus to the box.
  test.skipIf(!browserInstalled)(
    "the header search on a phone keeps the header on screen, fits its results on a short screen and hands over to the box, with the query, when the header widens",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      for (let n = 1; n <= 12; n++) {
        await post(cookie, "/api/v1/tasks", { title: `Fitting result ${n}` });
      }
      // NOTE: Codex r8 on #983. A project two levels down, so the phone header carries its trail
      // ("…", the parent, the project) beside the search icon.
      const root = await post(cookie, "/api/v1/projects", { title: "Clients" });
      const middle = await post(cookie, "/api/v1/projects", {
        title: "Exemplo",
        parentId: root.id,
      });
      const leaf = await post(cookie, "/api/v1/projects", {
        title: "Agent rollout",
        parentId: middle.id,
      });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      const page = await context.newPage();
      const found: string[] = [];
      const box = page.getByRole("combobox", { name: "Search tasks" });
      const icon = page.getByRole("button", { name: "Search tasks" });
      try {
        for (const density of ["compact", "comfortable"] as const) {
          await page.goto(`${origin}/minhas`);
          await page.evaluate(
            (value) => localStorage.setItem("@app:density", value),
            density,
          );
          for (const width of [320, 360, 390, 414]) {
            await page.setViewportSize({ width, height: 860 });
            await page.goto(`${origin}/minhas`);
            await page.waitForLoadState("networkidle");
            const off = await page.evaluate((width) => {
              const header = document.querySelector("header");
              if (!header) return ["no header"];
              return [...header.querySelectorAll("a, button")]
                .filter((el) => el.getClientRects().length > 0)
                .filter((el) => el.getBoundingClientRect().right > width + 0.5)
                .map(
                  (el) =>
                    el.getAttribute("aria-label") ??
                    el.textContent ??
                    el.tagName,
                );
            }, width);
            for (const name of off) {
              found.push(`${density} @${width}px: "${name}" runs off screen`);
            }

            await page.goto(`${origin}/p/${leaf.id}`);
            await page.waitForLoadState("networkidle");
            const more = page.getByRole("button", {
              name: "Show the rest of the path",
            });
            const clipped = await more
              .evaluate((el) => {
                const button = el.getBoundingClientRect();
                const nav = el.closest("nav")?.getBoundingClientRect();
                return (
                  !nav ||
                  button.width === 0 ||
                  button.left < nav.left - 0.5 ||
                  button.right > nav.right + 0.5
                );
              })
              .catch(() => true);
            if (clipped) {
              found.push(`${density} @${width}px: the trail's "…" is cut off`);
              continue;
            }
            await more.click();
            try {
              await page
                .getByRole("menuitem", { name: "Clients" })
                .waitFor({ timeout: 5_000 });
            } catch {
              found.push(
                `${density} @${width}px: the trail's "…" opens nothing`,
              );
            }
            await page.keyboard.press("Escape");
          }
        }
        await page.evaluate(() => localStorage.removeItem("@app:density"));

        await page.setViewportSize({ width: 390, height: 340 });
        await page.goto(`${origin}/minhas`);
        await page.waitForLoadState("networkidle");
        await icon.click();
        await box.waitFor({ state: "visible", timeout: 5_000 });
        // NOTE: Codex r8 on #983. The icon stays marked (the hover fill) while its popover is open,
        // with the mouse moved away so hover is not what paints it.
        await page.mouse.move(5, 330);
        const marked = await page
          .waitForFunction(
            () => {
              const icon = document.querySelector(
                "header button[aria-keyshortcuts='/']",
              );
              const probe = document.createElement("div");
              probe.style.background = "var(--color-bg-hover)";
              document.body.append(probe);
              const hover = getComputedStyle(probe).backgroundColor;
              probe.remove();
              return (
                icon !== null &&
                getComputedStyle(icon).backgroundColor === hover
              );
            },
            undefined,
            { timeout: 2_000 },
          )
          .then(() => true)
          .catch(() => false);
        if (!marked) {
          found.push("the icon looks the same with its popover open");
        }
        await page.keyboard.type("Fitting result");
        const options = page.getByRole("option", { name: /Fitting result/ });
        await options.first().waitFor({ timeout: 15_000 });
        const list = page.locator(
          "[role='dialog'] [role='listbox'][aria-label='Search tasks']",
        );
        const count = await options.count();
        if (count !== 8) {
          found.push(`short screen: ${count} results, not the search's 8`);
        }
        const bottom = await list.evaluate(
          (el) => el.getBoundingClientRect().bottom,
        );
        if (bottom > 340 + 0.5) {
          found.push(`short screen: the results end at ${bottom}px of 340`);
        }
        // NOTE: scrolled as a person scrolls, with the wheel over the list, then picked with a
        // click: a list that does not scroll leaves the eighth result under the screen's edge.
        await list.hover();
        await page.mouse.wheel(0, 2_000);
        const eighth = options.nth(count - 1);
        // NOTE: the wheel returns before the scroll ends; wait for the row to be inside the list
        // and the screen, or the time limit, rather than for a fixed time (Codex r3 on #983).
        const settled = await page
          .waitForFunction(
            (selector) => {
              const list = document.querySelector(selector);
              const rows = list?.querySelectorAll("[role='option']");
              const row = rows?.[rows.length - 1];
              if (!list || !row) return false;
              const bottom = row.getBoundingClientRect().bottom;
              return (
                bottom <= list.getBoundingClientRect().bottom + 0.5 &&
                bottom <= window.innerHeight + 0.5
              );
            },
            "[role='dialog'] [role='listbox'][aria-label='Search tasks']",
            { timeout: 5_000 },
          )
          .then(() => true)
          .catch(() => false);
        const last = await eighth.evaluate(
          (el) => el.getBoundingClientRect().bottom,
        );
        if (!settled || last > 340 + 0.5) {
          found.push(`short screen: the last result ends at ${last}px of 340`);
        } else {
          const title = (await eighth.textContent()) ?? "";
          await eighth.click();
          try {
            await page.waitForURL(/\/t\/\d+$/, { timeout: 15_000 });
            await taskPanelLoaded(page);
            const heading = await page
              .locator("[role='dialog'] [data-task-loaded]")
              .first()
              .textContent();
            const name = title.replace(/#\d+.*$/, "").trim();
            if (!heading?.includes(name)) {
              found.push(`short screen: the eighth result opened another task`);
            }
          } catch {
            found.push("short screen: the eighth result opened no task");
          }
        }

        await page.setViewportSize({ width: 768, height: 860 });
        await page.goto(`${origin}/minhas`);
        await page.waitForLoadState("networkidle");
        await icon.click();
        await box.waitFor({ state: "visible", timeout: 5_000 });
        await page.keyboard.type("Fitting");
        await page.setViewportSize({ width: 1280, height: 860 });
        try {
          await page
            .getByRole("dialog", { name: "Search tasks" })
            .waitFor({ state: "detached", timeout: 5_000 });
        } catch {
          found.push("widened: the popover stayed open over the box");
        }
        if ((await box.count()) !== 1) {
          found.push(`widened: ${await box.count()} search boxes on screen`);
        } else if (
          // NOTE: Radix hands the focus over in a later turn than it removes the popover (Codex
          // r10 on #983), so the focus is waited for, within a bound.
          !(await box
            .evaluate(
              (el) =>
                new Promise<boolean>((resolve) => {
                  const started = performance.now();
                  const check = () => {
                    if (el === document.activeElement) resolve(true);
                    else if (performance.now() - started > 2_000)
                      resolve(false);
                    else requestAnimationFrame(check);
                  };
                  check();
                }),
            )
            .catch(() => false))
        ) {
          found.push("widened: the focus did not move to the box");
        } else if ((await box.inputValue()) !== "Fitting") {
          found.push(
            `widened: the box holds "${await box.inputValue()}", not what was typed`,
          );
        }

        // NOTE: Codex r6 on #983. Narrowed again, the box goes out of sight holding "Fitting" and
        // must search nothing from there: a task created elsewhere rereads the live views (the
        // sidebar's counters are the sign the round ran) and no search goes out with them.
        await page
          .locator("main")
          .first()
          .click({ position: { x: 5, y: 5 } });
        await page.setViewportSize({ width: 390, height: 860 });
        await icon.waitFor({ state: "visible", timeout: 5_000 });
        const searches: string[] = [];
        page.on("request", (request) => {
          if (new URL(request.url()).pathname === "/api/v1/tasks/search") {
            searches.push(request.postData() ?? "");
          }
        });
        const counted = page.waitForRequest(
          (request) =>
            new URL(request.url()).pathname === "/api/v1/views/counts",
          { timeout: 15_000 },
        );
        await post(cookie, "/api/v1/tasks", { title: "Fitting elsewhere" });
        try {
          await counted;
          // NOTE: Codex r7 on #983. The board showing the new task is the live round finished: the
          // search a hidden box would send goes out in that same round, so it is recorded by now.
          await page
            .locator("main")
            .getByText("Fitting elsewhere")
            .first()
            .waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          if (searches.length > 0) {
            found.push(
              `narrowed: the hidden box searched on a live change (${searches.length})`,
            );
          }
        } catch {
          found.push("narrowed: no live round followed the new task");
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#270. On the consent screen an agent row with a long name and handle and
  // both badges ran past the card: the "Act as" group is a <fieldset>, whose UA style is
  // `min-inline-size: min-content`, so it never shrank below its widest row (measured 874px in a
  // 308-448px card, at every width) and the name never truncated. The row must end where the
  // Approve button ends, inside the card, with the name cut by an ellipsis and both badges whole,
  // and at 390px nothing may scroll sideways. The consent read is answered with that agent.
  test.skipIf(!browserInstalled)(
    "the consent screen's agent row stays inside the card at every width",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const client = (await call(cookie, "/api/mcp/oauth/register", {
        client_name: "Claude Code (projects)",
        redirect_uris: ["http://127.0.0.1:7777/callback"],
      })) as { client_id: string };
      const query = new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:7777/callback",
        response_type: "code",
        code_challenge: createHash("sha256")
          .update(randomBytes(32).toString("base64url"))
          .digest("base64url"),
        code_challenge_method: "S256",
        state: "consent-row",
      });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      await context.route(
        /\/api\/mcp\/oauth\/consent\/[^/]+$/,
        async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          const response = await route.fetch();
          const body = (await response.json()) as { agents: unknown[] };
          await route.fulfill({
            response,
            json: {
              ...body,
              agents: [
                {
                  id: "1",
                  handle: "claude-code-research-assistant-with-a-long-handle",
                  name: "Claude Code research assistant with a long name",
                  isDefault: true,
                  connected: true,
                },
              ],
            },
          });
        },
      );
      const page = await context.newPage();
      const found: string[] = [];
      try {
        for (const width of [1280, 768, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await page.goto(`${origin}/api/mcp/oauth/authorize?${query}`);
          await page.getByRole("radio").first().waitFor({ timeout: 15_000 });
          await page.waitForLoadState("networkidle");
          const m = await page.evaluate(() => {
            const box = (el: Element | null | undefined) => {
              const r = el?.getBoundingClientRect();
              return r ? { left: r.left, right: r.right } : null;
            };
            const row = document.querySelector("fieldset label");
            const card = row?.closest(".rounded-2xl");
            const approve = [...document.querySelectorAll("button")].find(
              (b) => b.textContent?.trim() === "Approve",
            );
            const name = row?.querySelector(".truncate") as HTMLElement | null;
            const badges = [...(row?.querySelectorAll("span") ?? [])]
              .filter((s) => /^(Default|Connected)$/.test(s.textContent ?? ""))
              .map((s) => ({
                text: s.textContent,
                box: box(s),
                cut: s.scrollWidth > s.clientWidth,
              }));
            const scrollers = [
              document.scrollingElement,
              ...document.querySelectorAll("*"),
            ]
              .filter((el): el is Element => !!el)
              .filter((el) => {
                const overflow = getComputedStyle(el).overflowX;
                return (
                  (el === document.scrollingElement ||
                    overflow === "auto" ||
                    overflow === "scroll") &&
                  el.scrollWidth > el.clientWidth + 1
                );
              })
              .map(
                (el) =>
                  `${el.tagName.toLowerCase()} ${el.scrollWidth}>${el.clientWidth}`,
              );
            const cs = card ? getComputedStyle(card) : null;
            const cardBox = box(card);
            return {
              row: box(row),
              approve: box(approve),
              inner:
                cardBox && cs
                  ? {
                      left:
                        cardBox.left +
                        Number.parseFloat(cs.borderLeftWidth) +
                        Number.parseFloat(cs.paddingLeft),
                      right:
                        cardBox.right -
                        Number.parseFloat(cs.borderRightWidth) -
                        Number.parseFloat(cs.paddingRight),
                    }
                  : null,
              truncated: name ? name.scrollWidth > name.clientWidth : false,
              badges,
              scrollers,
            };
          });
          const at = `@${width}px`;
          if (!m.row || !m.approve || !m.inner) {
            found.push(`${at}: no row, card or Approve button`);
            continue;
          }
          if (Math.abs(m.row.right - m.approve.right) > 1) {
            found.push(
              `${at}: the row ends at ${Math.round(m.row.right)}, Approve at ${Math.round(m.approve.right)}`,
            );
          }
          if (m.row.right > m.inner.right + 1) {
            found.push(
              `${at}: the row runs ${Math.round(m.row.right - m.inner.right)}px past the card`,
            );
          }
          if (!m.truncated)
            found.push(`${at}: the name is not cut with an ellipsis`);
          if (m.badges.length !== 2)
            found.push(`${at}: ${m.badges.length} badges`);
          for (const badge of m.badges) {
            if (
              badge.cut ||
              !badge.box ||
              badge.box.right > m.row.right ||
              badge.box.right > m.inner.right + 1
            ) {
              found.push(`${at}: the ${badge.text} badge is cut`);
            }
          }
          if (width === 390 && m.scrollers.length > 0) {
            found.push(`${at}: scrolls sideways (${m.scrollers.join(", ")})`);
          }
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#250. A modal that loads when it opens is drawn first with its loading
  // state and then with what loaded, at another height. Centered on its own height, it moved its
  // top edge by half the difference in one frame: "Move task" went from 286 to 388 px and rose
  // 51 px, "Privacy and members" shrank from 315 to 235 px. Nobody has touched it while it loads, so
  // through the answer and through a failure, at desktop and phone widths, it slides to the new
  // center (bunfire#416, ported back): the top edge moves in one direction only and over at least
  // two painted frames, never in one jump, the bottom edge too once the entry zoom ended, and it
  // ends centered. The move dialog, whose loading rows are as tall as its list can get, does not
  // move at all when a full list lands. Every answer comes 600ms late, as on a slow network, and
  // each frame is read after it was painted, including the ones of the entry animation.
  test.skipIf(!browserInstalled)(
    "a modal that loads on open slides to the center of what loaded, never jumping",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const shared = await post(cookie, "/api/v1/projects", {
        title: "Shared",
      });
      // NOTE: enough projects for the move list to reach its own scroll height.
      for (let i = 1; i <= 6; i++) {
        const parent = await post(cookie, "/api/v1/projects", {
          title: `Area ${i}`,
        });
        await post(cookie, "/api/v1/projects", {
          title: `Area ${i} child`,
          parentId: parent.id,
        });
      }
      const task = await post(cookie, "/api/v1/tasks", {
        title: "Move me",
        projectId: shared.id,
      });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      // NOTE: armed only once the page settled, so the page's own reads of the same routes are not
      // the ones held back or refused.
      let armed = false;
      let failWith: number | null = null;
      const late = async (
        route: Parameters<Parameters<typeof context.route>[1]>[0],
        fails: boolean,
      ) => {
        if (!armed || route.request().method() !== "GET") {
          return route.continue();
        }
        await Bun.sleep(600);
        if (fails && failWith !== null) {
          return route.fulfill({ status: failWith, json: { error: "no" } });
        }
        return route.continue();
      };
      await context.route("**/api/v1/projects/tree**", (route) =>
        late(route, true),
      );
      await context.route(`**/api/v1/projects/${shared.id}`, (route) =>
        late(route, true),
      );
      await context.route(`**/api/v1/projects/${shared.id}/audience`, (route) =>
        late(route, false),
      );
      await context.route("**/api/v1/people?**", (route) => late(route, false));
      await readBeforePaint(context);
      const page = await context.newPage();
      await throttleCpu(context, page);
      const found: string[] = [];
      const measured: string[] = [];
      const cases = [
        {
          name: "Move task",
          path: `/t/${task.id}`,
          fail: 500,
          // NOTE: its loading rows are as tall as the list can get, and these projects fill it.
          holdsHeight: true,
          open: async () => {
            await page
              .getByRole("dialog")
              .getByRole("button", { name: "Move to…" })
              .click();
          },
          loaded: (failed: boolean) =>
            failed ? "[role='alert']" : "ul[aria-label='Projects']",
        },
        {
          name: "Privacy and members",
          path: `/p/${shared.id}`,
          fail: 403,
          holdsHeight: false,
          open: async () => {
            await page
              .locator("main")
              .getByRole("button", { name: "Actions for Shared" })
              .first()
              .click();
            await page
              .getByRole("menuitem", { name: "Privacy and members" })
              .click();
          },
          loaded: (failed: boolean) =>
            failed ? "[role='alert']" : "form#project-sharing",
        },
      ];
      try {
        for (const width of [1280, 390]) {
          for (const modal of cases) {
            for (const failed of [false, true]) {
              const at = `${modal.name} @${width}px${failed ? ` answering ${modal.fail}` : ""}`;
              armed = false;
              failWith = failed ? modal.fail : null;
              await page.setViewportSize({ width, height: 844 });
              await page.goto(`${origin}${modal.path}`);
              await page.waitForLoadState("networkidle");
              // NOTE: fazer-ai/projects#612. Each frame is read before it is painted (`readBeforePaint`):
              // read in a message posted from requestAnimationFrame, after the paint, a task that ran
              // first (an answer landing, React finishing a render that yielded) had already changed
              // the body, and the read laid out a height no frame painted, which the modal's observer
              // puts back before the next paint (measured at 8x CPU throttling: 7 runs in 10 failed on
              // that read, "579 ×30, 603, 579, 585 ...", with the frame read before the paint at 579).
              await page.evaluate((title) => {
                const w = window as unknown as { __frames: unknown[] };
                w.__frames = [];
                (window as unknown as BeforePaint).__beforePaint(() => {
                  const heading = [
                    ...document.querySelectorAll("[role='dialog'] h2"),
                  ].find((h) => h.textContent === title);
                  const dialog = heading?.closest("[role='dialog']");
                  if (!dialog) return;
                  const rect = dialog.getBoundingClientRect();
                  w.__frames.push({
                    top: Math.round(rect.top),
                    bottom: Math.round(rect.bottom),
                    opacity: Number(getComputedStyle(dialog).opacity),
                  });
                });
              }, modal.name);
              armed = true;
              await modal.open();
              const dialog = page.getByRole("dialog").filter({
                has: page.getByRole("heading", { name: modal.name }),
              });
              await dialog
                .locator(modal.loaded(failed))
                .first()
                .waitFor({ timeout: 10_000 });
              await page.waitForTimeout(400);
              const frames = (
                (await page.evaluate(
                  () => (window as unknown as { __frames: unknown[] }).__frames,
                )) as { top: number; bottom: number; opacity: number }[]
              ).filter((frame) => frame.opacity > 0.01);
              const first = frames[0];
              const last = frames.at(-1);
              if (!first || !last) {
                found.push(`${at}: never painted`);
                continue;
              }
              measured.push(
                `${at}: top ${first.top} -> ${last.top}, height ${first.bottom - first.top} -> ${last.bottom - last.top}`,
              );
              const tops = frames.map((frame) => frame.top).join(", ");
              // NOTE: the top edge, from the first frame (the entry zoom is anchored at the top); the
              // bottom edge once the entry zoom ended (opacity 1), which scales the box while it runs.
              const settled = frames.find((frame) => frame.opacity === 1);
              const settledAt = settled
                ? frames.indexOf(settled)
                : frames.length;
              for (const [edge, from] of [
                ["top", 0],
                ["bottom", settledAt],
              ] as const) {
                const run = frames.slice(from);
                const way = Math.sign(
                  (run.at(-1)?.[edge] ?? 0) - (run[0]?.[edge] ?? 0),
                );
                const turned = run.some(
                  (frame, i) =>
                    i > 0 &&
                    frame[edge] !== run[i - 1]?.[edge] &&
                    Math.sign(frame[edge] - (run[i - 1]?.[edge] ?? 0)) !== way,
                );
                if (turned) {
                  found.push(
                    `${at}: the ${edge} edge turned back (${run.map((frame) => frame[edge]).join(", ")})`,
                  );
                }
              }
              if (first.top !== last.top) {
                const between = frames.filter(
                  (frame) =>
                    Math.min(first.top, last.top) < frame.top &&
                    frame.top < Math.max(first.top, last.top),
                );
                if (between.length < 2) {
                  found.push(
                    `${at}: the top edge jumped instead of sliding (${tops})`,
                  );
                }
              }
              if (Math.abs(last.top - (844 - last.bottom)) > 1) {
                found.push(
                  `${at}: ended ${last.top}px from the top and ${844 - last.bottom}px from the bottom`,
                );
              }
              if (modal.holdsHeight && !failed && first.top !== last.top) {
                found.push(`${at}: the top edge painted at ${tops}`);
              }
              if (
                modal.holdsHeight &&
                !failed &&
                settled &&
                settled.bottom !== last.bottom
              ) {
                found.push(
                  `${at}: the bottom edge moved from ${settled.bottom} to ${last.bottom}`,
                );
              }
              if (last.bottom > 844) {
                found.push(`${at}: runs off the bottom (${last.bottom})`);
              }
            }
          }
        }
      } finally {
        await context.close();
      }
      console.log(measured.join("\n"));
      expect(found).toEqual([]);
    },
    180_000,
  );

  // NOTE: the pin is the first frame's height in pixels against a `50dvh` that follows the viewport,
  // so a resize with the dialog open drifted it off center (the attachment viewer, opened at 900px
  // and resized to 1100px, sat 116px from the top and 16px from the bottom), and a body that grew
  // to the bottom edge was cut there with the top of the screen empty (#587). A resize re-centers
  // it at once, and the growth slides it to the center, capped at the viewport less its margins.
  test.skipIf(!browserInstalled)(
    "a modal is centered again on a resize and when it grows to the bottom edge",
    async () => {
      const ana = await createHuman({
        email: "ana@example.com",
        handle: "ana",
        name: "Ana",
        role: "ADMIN",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const shared = await post(cookie, "/api/v1/projects", {
        title: "Shared",
      });
      const task = await post(cookie, "/api/v1/tasks", {
        title: "Move me",
        projectId: shared.id,
      });
      const context = await browser.newContext();
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      const page = await context.newPage();
      const found: string[] = [];
      const edges = () =>
        page.evaluate(() => {
          const heading = [
            ...document.querySelectorAll("[role='dialog'] h2"),
          ].find((h) => h.textContent === "Move task");
          const dialog = heading?.closest("[role='dialog']") as HTMLElement;
          const rect = dialog.getBoundingClientRect();
          return {
            top: Math.round(rect.top),
            bottom: Math.round(window.innerHeight - rect.bottom),
          };
        });
      try {
        await page.setViewportSize({ width: 1280, height: 844 });
        await page.goto(`${origin}/t/${task.id}`);
        await page.waitForLoadState("networkidle");
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "Move to…" })
          .click();
        await page
          .getByRole("dialog")
          .locator("ul[aria-label='Projects']")
          .first()
          .waitFor({ timeout: 10_000 });
        await page.waitForTimeout(400);
        for (const height of [1100, 600, 844]) {
          await page.setViewportSize({ width: 1280, height });
          await page.waitForTimeout(200);
          const at = await edges();
          if (Math.abs(at.top - at.bottom) > 1) {
            found.push(
              `resized to ${height}px: ${at.top}px from the top, ${at.bottom}px from the bottom`,
            );
          }
        }
        await page.evaluate(() => {
          const heading = [
            ...document.querySelectorAll("[role='dialog'] h2"),
          ].find((h) => h.textContent === "Move task");
          const dialog = heading?.closest("[role='dialog']") as HTMLElement;
          const filler = document.createElement("div");
          filler.style.height = "600px";
          filler.style.flexShrink = "0";
          dialog.appendChild(filler);
        });
        // NOTE: past the 260ms slide.
        await page.waitForTimeout(600);
        const grown = await edges();
        if (grown.top !== 16 || grown.bottom !== 16) {
          found.push(
            `grown to the bottom edge: ${grown.top}px from the top, ${grown.bottom}px from the bottom`,
          );
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    60_000,
  );

  // NOTE: fazer-ai/projects#250, reworked in bunfire#416 and ported back. A modal whose body
  // changes height while open (an answer landing over its loading state, rows removed) used to
  // move its top edge by half the difference in one frame; pinning the top fixed that but left a
  // dialog that shrank far off center (measured in bunfire at 860px: 10 rows down to 3 left it
  // 151px from the top and 457px from the bottom). Until the person touches it, the dialog now
  // slides to the new center: both edges move together, each in one direction, over a few frames,
  // and it ends centered. After a pointerdown or a keydown inside it, the top edge stays put unless
  // the dialog reaches the bottom edge. Blocks are appended to the body of the "New agent" dialog
  // in Settings, which loads nothing, so every change of height here is the test's own. Every frame
  // is read after it was painted: a MessageChannel message posted from requestAnimationFrame is
  // delivered after that frame's paint. It runs in Chromium and, when Playwright's WebKit is
  // installed (`bunx playwright install webkit`), in WebKit too.
  for (const engine of MODAL_ENGINES) {
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: a modal whose body changes height slides to the center until it is touched`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const measured: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          const page = await openAgentModal(context, origin);
          if (!own) await throttleCpu(context, page);
          const errors = watchModalErrors(page);

          const slides = async (
            label: string,
            change: ModalChange,
            tolerance = 1,
          ) => {
            const frames = await framesAround(page, change);
            measured.push(`${label}: ${describeFrames(frames)}`);
            found.push(...slideProblems(label, frames, tolerance));
          };
          await slides("grows a little", { append: 120 });
          const room = await page.evaluate(
            () =>
              window.innerHeight -
              (document.querySelector("[role='dialog']") as HTMLElement)
                .offsetHeight,
          );
          await slides("grows to near full height", { append: room - 72 });
          await slides("shrinks", { removeAll: true });

          // NOTE: once the person has typed in it, the top edge stays where it is.
          await page.evaluate(() => {
            const body = document.querySelector(
              "[role='dialog'] [data-modal-body]",
            );
            const field = document.createElement("textarea");
            field.dataset.typed = "";
            body?.appendChild(field);
          });
          await page.waitForTimeout(500);
          await page.locator("[data-typed]").click();
          await page.keyboard.type("x");
          const typed = await framesAround(page, { append: 150 });
          measured.push(`grows after typing: ${describeFrames(typed)}`);
          const typedTops = new Set(typed.map((frame) => frame.top));
          if (typedTops.size !== 1) {
            found.push(
              `grows after typing: the top edge moved (${[...typedTops].join(", ")})`,
            );
          }
          if (typed.at(-1)?.bottom === typed[0]?.bottom) {
            found.push("grows after typing: the body never grew");
          }
          // NOTE: unless it reaches the bottom edge with room above: then it slides to the center.
          const left = await page.evaluate(() => {
            const dialog = document.querySelector(
              "[role='dialog']",
            ) as HTMLElement;
            return window.innerHeight - dialog.getBoundingClientRect().bottom;
          });
          await slides("grows to the bottom edge after typing", {
            append: Math.round(left) + 40,
          });

          for (const height of [1100, 600, MODAL_VIEWPORT]) {
            await page.setViewportSize({ width: 1280, height });
            await page.waitForTimeout(200);
            const at = await page.evaluate(() => {
              const rect = (
                document.querySelector("[role='dialog']") as HTMLElement
              ).getBoundingClientRect();
              return {
                top: rect.top,
                bottom: window.innerHeight - rect.bottom,
              };
            });
            measured.push(
              `resized to ${height}px: ${at.top.toFixed(1)} from the top, ${at.bottom.toFixed(1)} from the bottom`,
            );
            if (Math.abs(at.top - at.bottom) > 1) {
              found.push(
                `resized to ${height}px: ${at.top.toFixed(1)}px from the top, ${at.bottom.toFixed(1)}px from the bottom`,
              );
            }
          }
          found.push(...(await errors()));
        } finally {
          await context.close();
          await own?.close();
        }
        console.log(`${engine.name}\n${measured.join("\n")}`);
        expect(found).toEqual([]);
      },
      120_000,
    );

    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: with reduced motion a modal whose body changes height moves straight to the center`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const measured: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
          reducedMotion: "reduce",
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          const page = await openAgentModal(context, origin);
          if (!own) await throttleCpu(context, page);
          const errors = watchModalErrors(page);
          for (const [label, change] of [
            ["grows", { append: 240 }],
            ["shrinks", { removeAll: true }],
          ] as const) {
            const frames = await framesAround(page, change);
            measured.push(`${label}: ${describeFrames(frames)}`);
            const first = frames[0];
            const last = frames.at(-1);
            if (!first || !last) {
              found.push(`${label}: never painted`);
              continue;
            }
            const between = frames.filter(
              (frame) =>
                !(frame.top === first.top && frame.bottom === first.bottom) &&
                !(frame.top === last.top && frame.bottom === last.bottom),
            );
            if (between.length > 0) {
              found.push(
                `${label}: painted ${between.length} frame(s) between the start and the end`,
              );
            }
            if (
              Math.abs(last.top - (MODAL_VIEWPORT - last.bottom)) > 1 ||
              last.top === first.top
            ) {
              found.push(`${label}: ended at ${describeFrames([last])}`);
            }
          }
          found.push(...(await errors()));
        } finally {
          await context.close();
          await own?.close();
        }
        console.log(`${engine.name}, reduced motion\n${measured.join("\n")}`);
        expect(found).toEqual([]);
      },
      120_000,
    );

    // NOTE: two holes in the first version of the slide (bunfire#416, review round 1): a report of
    // a change of width lifted max-height to measure and clamped a scrolled body to its top, and a
    // body that grew before the observer's first report was taken as the painted height, which left
    // the dialog cut at the bottom edge with room above. The third, a press in the middle of a
    // slide, is in the test below, driven by real pointer input.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: a modal keeps its scroll through a change of width, and is checked on the observer's first report`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const measured: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);

          // A scrolled body through a change of width only.
          const scrolling = await openAgentModal(context, origin);
          const scrollErrors = watchModalErrors(scrolling);
          // NOTE: above the form, so the text that wraps at the narrower width is below what is on
          // screen: appended, Chromium's scroll anchoring moved the scroll by the rows that wrapped
          // above it (300 to 316), with or without the change to the modal.
          await scrolling.evaluate(() => {
            const body = document.querySelector(
              "[role='dialog'] [data-modal-body]",
            );
            const block = document.createElement("div");
            block.style.height = "1500px";
            block.style.flexShrink = "0";
            body?.prepend(block);
          });
          await scrolling.waitForTimeout(600);
          await scrolling.evaluate(() => {
            const body = document.querySelector(
              "[role='dialog'] [data-modal-body]",
            ) as HTMLElement;
            body.scrollTop = 300;
          });
          // NOTE: narrow enough that the dialog itself narrows (it is `max-w-md` wide).
          await scrolling.setViewportSize({
            width: 400,
            height: MODAL_VIEWPORT,
          });
          await scrolling.waitForTimeout(300);
          const scrollTop = await scrolling.evaluate(
            () =>
              (
                document.querySelector(
                  "[role='dialog'] [data-modal-body]",
                ) as HTMLElement
              ).scrollTop,
          );
          measured.push(`scrolled to 300, width 1280 -> 400: at ${scrollTop}`);
          if (Math.abs(scrollTop - 300) > 1) {
            found.push(
              `a change of width moved the scrolled body to ${scrollTop}`,
            );
          }
          found.push(...(await scrollErrors()).map((e) => `scroll: ${e}`));
          await scrolling.close();

          // A body that grows before the observer's first report.
          const early = await context.newPage();
          await early.goto(`${origin}/org/settings/agents`);
          const earlyErrors = watchModalErrors(early);
          await early
            .getByRole("button", { name: "New agent" })
            .waitFor({ timeout: 15_000 });
          await early.evaluate(() => {
            const watcher = new MutationObserver(() => {
              const body = document.querySelector(
                "[role='dialog'] [data-modal-body]",
              );
              if (!body) return;
              watcher.disconnect();
              const block = document.createElement("div");
              block.style.height = "400px";
              block.style.flexShrink = "0";
              body.appendChild(block);
            });
            watcher.observe(document.body, { childList: true, subtree: true });
          });
          await early.getByRole("button", { name: "New agent" }).click();
          await early.getByRole("dialog").waitFor({ timeout: 10_000 });
          await early.waitForTimeout(800);
          const at = await early.evaluate(() => {
            const rect = (
              document.querySelector("[role='dialog']") as HTMLElement
            ).getBoundingClientRect();
            return {
              top: Math.round(rect.top * 10) / 10,
              bottom: Math.round((window.innerHeight - rect.bottom) * 10) / 10,
            };
          });
          measured.push(
            `grown before the first report: ${at.top} from the top, ${at.bottom} from the bottom`,
          );
          if (Math.abs(at.top - at.bottom) > 1) {
            found.push(
              `grown before the first report: ${at.top}px from the top, ${at.bottom}px from the bottom`,
            );
          }
          found.push(...(await earlyErrors()).map((e) => `early: ${e}`));
        } finally {
          await context.close();
          await own?.close();
        }
        console.log(`${engine.name}, holes\n${measured.join("\n")}`);
        expect(found).toEqual([]);
      },
      120_000,
    );

    // NOTE: bunfire#416, review rounds 1 to 3. Every press here is real input (page.mouse and the
    // keyboard), never HTMLElement.click(), which dispatches no pointer events and so never reached
    // the code that freezes a slide under a press: that is how a click on the X in the middle of a
    // slide, frozen by its pointerdown and let go by its pointerup before the closing click ran,
    // faded out at its natural height unseen (round 3). Each case starts a slide, acts about 120ms
    // into it, and reads every painted frame until the panel is gone or settled. Top and height are
    // read from layout (computed `top` and `height`), since the exit zoom scales the painted box.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: a press, a click or an Esc in the middle of a slide, with real input, moves nothing painted`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const measured: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
        });
        const centerOf = async (page: Page, selector: string) => {
          const box = await page.locator(selector).first().boundingBox();
          if (!box) throw new Error(`${selector} has no box`);
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        };
        const cases: {
          name: string;
          closes: boolean;
          act: (page: Page) => Promise<void>;
        }[] = [
          {
            name: "the X clicked",
            closes: true,
            act: async (page) => {
              const at = await centerOf(
                page,
                "[role='dialog'] button[aria-label='Close']",
              );
              await page.mouse.move(at.x, at.y);
              await page.mouse.down();
              await page.waitForTimeout(60);
              await page.mouse.up();
            },
          },
          {
            name: "the backdrop clicked",
            closes: true,
            act: async (page) => {
              await page.mouse.move(8, 8);
              await page.mouse.down();
              await page.waitForTimeout(60);
              await page.mouse.up();
            },
          },
          {
            name: "a footer button pressed and released",
            closes: false,
            act: async (page) => {
              const at = await centerOf(page, "[data-noop]");
              await page.mouse.move(at.x, at.y);
              await page.mouse.down();
              await page.waitForTimeout(150);
              await page.mouse.up();
            },
          },
          {
            name: "a press dragged outside and released",
            closes: false,
            act: async (page) => {
              const at = await centerOf(
                page,
                "[role='dialog'] [data-modal-body]",
              );
              await page.mouse.move(at.x, at.y);
              await page.mouse.down();
              await page.mouse.move(8, 8, { steps: 4 });
              await page.waitForTimeout(60);
              await page.mouse.up();
            },
          },
          {
            name: "Esc pressed",
            closes: true,
            act: async (page) => {
              await page.keyboard.press("Escape");
            },
          },
        ];
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          for (const { name, closes, act } of cases) {
            // NOTE: the action has to land while the slide runs, and the time it takes Playwright
            // to read a box and send the input is not bounded on a loaded machine. An action that
            // lands after the slide proves nothing, so the case is set up again, up to three times,
            // instead of failing a modal that behaved.
            for (let attempt = 1; ; attempt++) {
              const page = await openAgentModal(context, origin);
              const errors = watchModalErrors(page);
              // NOTE: a button that does nothing, in the footer, next to the ones that close.
              await page.evaluate(() => {
                const dialog = document.querySelector(
                  "[role='dialog']",
                ) as HTMLElement;
                const noop = document.createElement("button");
                noop.type = "button";
                noop.textContent = "Noop";
                noop.dataset.noop = "";
                dialog.lastElementChild?.appendChild(noop);
              });
              await page.waitForTimeout(300);
              await startModalRecording(page);
              await page.evaluate(() => {
                const body = document.querySelector(
                  "[role='dialog'] [data-modal-body]",
                );
                const block = document.createElement("div");
                block.style.height = "240px";
                block.style.flexShrink = "0";
                body?.appendChild(block);
                (
                  window as unknown as { __rec: ModalRecording }
                ).__rec.events.push({ t: performance.now(), type: "grow" });
              });
              // NOTE: far enough into the slide that a box read just before the press is still
              // under the pointer when it lands (the eased slide moves a few px a frame by then).
              await page.waitForTimeout(120);
              await act(page);
              await page.waitForTimeout(closes ? 700 : 500);
              const rec = await stopModalRecording(page);
              const at = (type: string, after = 0) =>
                rec.events.find((e) => e.type === type && e.t > after)?.t;
              const grew = at("grow") ?? 0;
              const acted = rec.events.find(
                (e) =>
                  e.t > grew &&
                  (e.type === "pointerdown" || e.type === "keydown"),
              );
              const lifted = at("pointerup", grew);
              const shown = rec.frames.filter((f) => !f.gone);
              const before = shown.filter(
                (f) => f.t > grew && f.t < (acted?.t ?? 0),
              );
              const last = before.at(-1);
              measured.push(
                `${name}: ${rec.frames
                  .map((f) => {
                    if (f.gone) return "gone";
                    const mark =
                      f.t < (acted?.t ?? 0)
                        ? "s"
                        : f.read < (lifted ?? Infinity)
                          ? "p"
                          : "r";
                    return `${mark}${f.top}+${f.height}`;
                  })
                  .join(" -> ")}`,
              );
              const late =
                !acted ||
                !last ||
                acted.t - grew > 230 ||
                new Set(before.map((f) => f.top)).size < 2;
              if (late && attempt < 3) {
                measured.push(
                  `${name}: attempt ${attempt} landed outside the slide (${acted ? `${Math.round(acted.t - grew)}ms in` : "no action"}), set up again`,
                );
                await page.close();
                continue;
              }
              if (!acted || !last) {
                found.push(`${name}: no action was recorded after the growth`);
                await page.close();
                break;
              }
              if (late) {
                found.push(
                  `${name}: the action did not land in the middle of the slide (${Math.round(acted.t - grew)}ms in)`,
                );
              }
              // NOTE: what has to hold still: from the action to the end for a close (the backdrop's
              // pointerdown is outside the dialog, so for it from the click that closes it), and from
              // the press to the release for a press that does not close (a frame timed before the
              // release and read after it already has the released height).
              const from =
                name === "the backdrop clicked"
                  ? (at("click", grew) ?? 0)
                  : acted.t;
              const still = shown.filter(
                (f) => f.t > from && (closes || f.read < (lifted ?? Infinity)),
              );
              // NOTE: a press inside freezes the box at the frame painted before it. The backdrop's
              // click closes through a React update that may commit a frame later, so the slide can
              // paint one more frame there; the panel must then hold that one until it is gone.
              const reference =
                name === "the backdrop clicked" ? still[0] : last;
              const moved = still.filter(
                (f) =>
                  Math.abs(f.top - (reference?.top ?? 0)) > 0.5 ||
                  Math.abs(f.height - (reference?.height ?? 0)) > 0.5,
              );
              if (still.length < 2 || moved.length > 0) {
                found.push(
                  `${name}: ${moved.length} of ${still.length} frame(s) moved from ${reference?.top}+${reference?.height}`,
                );
              }
              if (closes && !rec.frames.at(-1)?.gone) {
                found.push(`${name}: the dialog did not close`);
              }
              if (!closes) {
                const after = shown.filter((f) => f.t > (lifted ?? Infinity));
                if (rec.frames.at(-1)?.gone || after.length === 0) {
                  found.push(`${name}: the dialog closed`);
                } else if (
                  after.some(
                    (f) => Math.abs(f.top - (reference?.top ?? 0)) > 0.5,
                  )
                ) {
                  found.push(`${name}: the top moved after the release`);
                }
              }
              if (closes && rec.frames.at(-1)?.gone) {
                // NOTE: the next opening is a new panel, centered on its own first frame.
                await page.getByRole("button", { name: "New agent" }).click();
                await page.getByRole("dialog").waitFor({ timeout: 10_000 });
                await page.waitForTimeout(500);
                const again = await modalGaps(page);
                measured.push(
                  `opened again after ${name}: ${again.top} from the top, ${again.bottom} from the bottom`,
                );
                if (Math.abs(again.top - again.bottom) > 1) {
                  found.push(
                    `opened again after ${name}: ${again.top}px from the top, ${again.bottom}px from the bottom`,
                  );
                }
              }
              found.push(...(await errors()).map((e) => `${name}: ${e}`));
              await page.close();
              break;
            }
          }

          // NOTE: opened again while the panel closed by Esc mid-slide is still fading out, so the
          // same node comes back: it starts fresh, centered on the height it has. The trigger is
          // under the fading overlay, so it is clicked from the page two frames after the Esc;
          // the press that matters here, the Esc, is real.
          const page = await openAgentModal(context, origin);
          const errors = watchModalErrors(page);
          await page.evaluate(() => {
            const body = document.querySelector(
              "[role='dialog'] [data-modal-body]",
            );
            const block = document.createElement("div");
            block.style.height = "240px";
            block.style.flexShrink = "0";
            body?.appendChild(block);
            document.addEventListener(
              "keydown",
              () => {
                requestAnimationFrame(() =>
                  requestAnimationFrame(() =>
                    [...document.querySelectorAll("button")]
                      .find((button) => button.textContent === "New agent")
                      ?.click(),
                  ),
                );
              },
              { once: true },
            );
          });
          await page.waitForTimeout(90);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(700);
          const back = await page.evaluate(() => {
            const dialog = document.querySelector(
              "[role='dialog']",
            ) as HTMLElement;
            const rect = dialog.getBoundingClientRect();
            return {
              state: dialog.dataset.state,
              inline: dialog.style.height + dialog.style.top,
              top: Math.round(rect.top * 10) / 10,
              bottom: Math.round((window.innerHeight - rect.bottom) * 10) / 10,
              block: dialog.querySelector("div[style*='240px']") !== null,
            };
          });
          measured.push(
            `opened again while fading out (${back.block ? "same panel" : "new panel"}): ${back.state}, ${back.top} from the top, ${back.bottom} from the bottom`,
          );
          if (
            !back.block ||
            back.state !== "open" ||
            back.inline !== "" ||
            Math.abs(back.top - back.bottom) > 1
          ) {
            found.push(
              `opened again while fading out: ${back.state}, inline "${back.inline}", ${back.top}px from the top, ${back.bottom}px from the bottom`,
            );
          }
          found.push(...(await errors()).map((e) => `reopen: ${e}`));
          await page.close();

          // NOTE: review round 4. The body grows past the old pin's max-height and the panel is
          // closed by Esc in the middle of the slide and reopened while it fades out. The reopened
          // panel was measured before its dropped pin committed, at the old capped height, and slid
          // from there: off center, growing downwards. Every painted frame from the reopen on must be
          // centered, at one height.
          const tall = await openAgentModal(context, origin);
          const tallErrors = watchModalErrors(tall);
          await startModalRecording(tall);
          await tall.evaluate(() => {
            const body = document.querySelector(
              "[role='dialog'] [data-modal-body]",
            );
            const block = document.createElement("div");
            block.style.height = "700px";
            block.style.flexShrink = "0";
            body?.appendChild(block);
            const rec = (window as unknown as { __rec: ModalRecording }).__rec;
            rec.events.push({ t: performance.now(), type: "grow" });
            document.addEventListener(
              "keydown",
              () => {
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    rec.events.push({ t: performance.now(), type: "reopen" });
                    [...document.querySelectorAll("button")]
                      .find((button) => button.textContent === "New agent")
                      ?.click();
                  }),
                );
              },
              { once: true },
            );
          });
          await tall.waitForTimeout(120);
          await tall.keyboard.press("Escape");
          await tall.waitForTimeout(700);
          const rec = await stopModalRecording(tall);
          const reopened = rec.events.find((e) => e.type === "reopen")?.t;
          const after = rec.frames.filter(
            (f) => !f.gone && reopened !== undefined && f.t > reopened,
          );
          const gaps = after.map((f) => ({
            top: f.top,
            bottom: Math.round((MODAL_VIEWPORT - f.top - f.height) * 10) / 10,
            height: f.height,
          }));
          measured.push(
            `reopened while fading out, taller than the old cap: ${gaps.map((g) => `${g.top}/${g.bottom}`).join(" -> ")}`,
          );
          const offCenter = gaps.filter((g) => Math.abs(g.top - g.bottom) > 1);
          const heights = new Set(gaps.map((g) => g.height));
          if (reopened === undefined || gaps.length < 5) {
            found.push("reopened taller: no frames after the reopen");
          } else if (offCenter.length > 0 || heights.size !== 1) {
            found.push(
              `reopened taller: ${offCenter.length} of ${gaps.length} frame(s) off center, heights ${[...heights].join(", ")}`,
            );
          }
          found.push(...(await tallErrors()).map((e) => `reopen tall: ${e}`));
        } finally {
          await context.close();
          await own?.close();
        }
        console.log(
          `${engine.name}, real input mid-slide\n${measured.join("\n")}`,
        );
        expect(found).toEqual([]);
      },
      120_000,
    );

    // NOTE: found in bunfire's own ports of bunfire#416 (bunfire#417). At a 900px viewport a dialog 865px tall is
    // centered at 17.5px; the cut check read rounded offsets (`18 + 865`), saw the dialog cut at the
    // bottom edge, and started a slide that moved nothing, settled on its 400ms timer and started
    // again for as long as the dialog was open (every frame under reduced motion). Once it has
    // settled, a dialog that does not change must not be touched again: no inline transition on any
    // frame and no write to its style attribute, for two seconds.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: a dialog centered on a half pixel is left alone once it settles`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const measured: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        try {
          for (const reducedMotion of ["no-preference", "reduce"] as const) {
            const context = await (own ?? browser).newContext({
              locale: "en-US",
              viewport: { width: 1280, height: 900 },
              reducedMotion,
            });
            await context.addCookies([
              { name: "projects_auth_token", value: cookieValue, url: origin },
            ]);
            const page = await openAgentModal(context, origin);
            const errors = watchModalErrors(page);
            await page.evaluate(() => {
              const dialog = document.querySelector(
                "[role='dialog']",
              ) as HTMLElement;
              const body = dialog.querySelector("[data-modal-body]");
              const block = document.createElement("div");
              block.style.flexShrink = "0";
              block.style.height = `${865 - Number.parseFloat(getComputedStyle(dialog).height)}px`;
              body?.appendChild(block);
            });
            await page.waitForTimeout(800);
            const watched = await page.evaluate(
              () =>
                new Promise<{
                  top: number;
                  height: number;
                  frames: number;
                  sliding: number;
                  writes: number;
                }>((resolve) => {
                  const dialog = document.querySelector(
                    "[role='dialog']",
                  ) as HTMLElement;
                  let writes = 0;
                  const watcher = new MutationObserver((records) => {
                    writes += records.length;
                  });
                  watcher.observe(dialog, {
                    attributes: true,
                    attributeFilter: ["style"],
                  });
                  let frames = 0;
                  let sliding = 0;
                  const start = performance.now();
                  const tick = () => {
                    frames += 1;
                    if (dialog.style.transition !== "") sliding += 1;
                    if (performance.now() - start < 2_000) {
                      requestAnimationFrame(tick);
                      return;
                    }
                    watcher.disconnect();
                    const style = getComputedStyle(dialog);
                    resolve({
                      top: Number.parseFloat(style.top),
                      height: Number.parseFloat(style.height),
                      frames,
                      sliding,
                      writes,
                    });
                  };
                  requestAnimationFrame(tick);
                }),
            );
            measured.push(
              `${reducedMotion}: ${watched.top}px from the top, ${watched.height}px tall; over ${watched.frames} frames, ${watched.sliding} with a transition, ${watched.writes} style write(s)`,
            );
            if (
              Math.abs(watched.height - 865) > 0.5 ||
              Math.abs(watched.top - 17.5) > 0.5
            ) {
              found.push(
                `${reducedMotion}: not at the half pixel the case needs (${watched.top}px, ${watched.height}px tall)`,
              );
            }
            if (watched.sliding > 0 || watched.writes > 0) {
              found.push(
                `${reducedMotion}: a still dialog was moved again: ${watched.sliding} frame(s) with a transition, ${watched.writes} style write(s) in 2s`,
              );
            }
            found.push(
              ...(await errors()).map((e) => `${reducedMotion}: ${e}`),
            );
            await context.close();
          }
        } finally {
          await own?.close();
        }
        console.log(`${engine.name}, half pixel\n${measured.join("\n")}`);
        expect(found).toEqual([]);
      },
      120_000,
    );

    // NOTE: found in bunfire's own ports of bunfire#416 (bunfire#421). A panel closed while idle was not frozen, so a
    // reopen during its exit animation kept the old pin: typed in, then grown at the bottom edge
    // with its top pinned off center, it came back off center, and its baseline matched what it
    // showed, so no report corrected it. Every opening starts centered on its own height.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: a panel closed while idle and reopened during its exit is centered on its own height`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const measured: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          const page = await openAgentModal(context, origin);
          const errors = watchModalErrors(page);
          await page.evaluate(() => {
            const body = document.querySelector(
              "[role='dialog'] [data-modal-body]",
            );
            const field = document.createElement("textarea");
            field.dataset.typed = "";
            body?.appendChild(field);
          });
          await page.waitForTimeout(500);
          await page.locator("[data-typed]").click();
          await page.keyboard.type("x");
          // NOTE: touched, so this grows at the bottom edge with the top where it was. 100px and not
          // bunfire's 200: the "New agent" dialog is taller than bunfire's playground modal, and 200px
          // reached the bottom edge, which slides it to the center and leaves nothing to prove.
          await page.evaluate(() => {
            const body = document.querySelector(
              "[role='dialog'] [data-modal-body]",
            );
            const block = document.createElement("div");
            block.style.height = "100px";
            block.style.flexShrink = "0";
            body?.appendChild(block);
          });
          await page.waitForTimeout(500);
          const pinned = await modalGaps(page);
          measured.push(
            `typed in and grown: ${pinned.top} from the top, ${pinned.bottom} from the bottom`,
          );
          if (Math.abs(pinned.top - pinned.bottom) < 20) {
            found.push(
              `the grown panel is not off center, so the case proves nothing (${pinned.top}/${pinned.bottom})`,
            );
          }
          await startModalRecording(page);
          await page.evaluate(() => {
            const rec = (window as unknown as { __rec: ModalRecording }).__rec;
            document.addEventListener(
              "keydown",
              () => {
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => {
                    rec.events.push({ t: performance.now(), type: "reopen" });
                    [...document.querySelectorAll("button")]
                      .find((button) => button.textContent === "New agent")
                      ?.click();
                  }),
                );
              },
              { once: true },
            );
          });
          // NOTE: closed while idle: no slide runs, since the growth above settled at the bottom.
          await page.keyboard.press("Escape");
          await page.waitForTimeout(700);
          const rec = await stopModalRecording(page);
          const reopened = rec.events.find((e) => e.type === "reopen")?.t;
          const after = rec.frames.filter(
            (f) => !f.gone && reopened !== undefined && f.t > reopened,
          );
          const gaps = after.map((f) => ({
            top: f.top,
            bottom: Math.round((MODAL_VIEWPORT - f.top - f.height) * 10) / 10,
          }));
          measured.push(
            `reopened during the exit: ${gaps.map((g) => `${g.top}/${g.bottom}`).join(" -> ")}`,
          );
          const same = await page.evaluate(
            () =>
              document.querySelector("[role='dialog'] [data-typed]") !== null,
          );
          const offCenter = gaps.filter((g) => Math.abs(g.top - g.bottom) > 1);
          if (!same) {
            found.push(
              "the reopen got a new panel, so the case proves nothing",
            );
          } else if (reopened === undefined || gaps.length < 5) {
            found.push("no frames after the reopen");
          } else if (offCenter.length > 0) {
            found.push(
              `${offCenter.length} of ${gaps.length} frame(s) after the reopen off center (${offCenter[0]?.top}/${offCenter[0]?.bottom})`,
            );
          }
          found.push(...(await errors()));
        } finally {
          await context.close();
          await own?.close();
        }
        console.log(`${engine.name}, reopened idle\n${measured.join("\n")}`);
        expect(found).toEqual([]);
      },
      120_000,
    );

    // NOTE: found in bunfire's own ports of bunfire#416 (bunfire#429). A body that changes height in its own mount
    // effect commits after <Modal> measured the pin and before it read the baseline, so the
    // baseline matched the new height, the first report saw no change, and the untouched dialog
    // stayed centered on the height it had for one render. The "New agent" dialog has no body that
    // sets state on mount, and a DOM change from outside lands after React's whole synchronous chain,
    // too late to fall in that window; so the change is made at the exact point React's would land:
    // right after the first read of the dialog's computed height (the pin), before the next one
    // (the baseline). Every painted frame once it settled must be centered.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: an untouched dialog whose body changes height between the pin and the baseline ends centered`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const measured: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          for (const change of ["grows", "shrinks"] as const) {
            const page = await context.newPage();
            await page.goto(`${origin}/org/settings/agents`);
            await page
              .getByRole("button", { name: "New agent" })
              .waitFor({ timeout: 15_000 });
            const errors = watchModalErrors(page);
            await page.evaluate((change) => {
              const original = window.getComputedStyle;
              let reads = 0;
              const block = () => {
                const div = document.createElement("div");
                div.dataset.mountBlock = "";
                div.style.height = "200px";
                div.style.flexShrink = "0";
                return div;
              };
              window.getComputedStyle = ((
                element: Element,
                pseudo?: string | null,
              ) => {
                const style = original.call(window, element, pseudo);
                if (element.getAttribute("role") !== "dialog" || reads > 0) {
                  return style;
                }
                return new Proxy(style, {
                  get(target, key) {
                    if (key !== "height" || reads > 0) {
                      const value = Reflect.get(target, key);
                      return typeof value === "function"
                        ? value.bind(target)
                        : value;
                    }
                    reads += 1;
                    const body = element.querySelector("[data-modal-body]");
                    if (change === "grows") {
                      const height = target.height;
                      body?.appendChild(block());
                      return height;
                    }
                    const added = block();
                    body?.appendChild(added);
                    const height = target.height;
                    added.remove();
                    return height;
                  },
                });
              }) as typeof window.getComputedStyle;
            }, change);
            await page.getByRole("button", { name: "New agent" }).click();
            await page.getByRole("dialog").waitFor({ timeout: 10_000 });
            await page.waitForTimeout(700);
            await startModalRecording(page);
            await page.waitForTimeout(800);
            const rec = await stopModalRecording(page);
            const frames = rec.frames.filter((f) => !f.gone);
            const gaps = frames.map((f) => ({
              top: f.top,
              bottom: Math.round((MODAL_VIEWPORT - f.top - f.height) * 10) / 10,
            }));
            const changed = await page.evaluate(
              () =>
                document.querySelectorAll("[role='dialog'] [data-mount-block]")
                  .length,
            );
            measured.push(
              `${change} (${changed} block(s) left): ${[...new Set(gaps.map((g) => `${g.top}/${g.bottom}`))].join(", ")} over ${gaps.length} frames`,
            );
            const offCenter = gaps.filter(
              (g) => Math.abs(g.top - g.bottom) > 1,
            );
            if (gaps.length < 10) {
              found.push(`${change}: too few frames recorded (${gaps.length})`);
            } else if (offCenter.length > 0) {
              found.push(
                `${change}: ${offCenter.length} of ${gaps.length} settled frame(s) off center (${offCenter[0]?.top}/${offCenter[0]?.bottom})`,
              );
            }
            if (changed !== (change === "grows" ? 1 : 0)) {
              found.push(
                `${change}: the body did not change as the case needs`,
              );
            }
            found.push(...(await errors()).map((e) => `${change}: ${e}`));
            await page.close();
          }
        } finally {
          await context.close();
          await own?.close();
        }
        console.log(`${engine.name}, changed on mount\n${measured.join("\n")}`);
        expect(found).toEqual([]);
      },
      120_000,
    );
    // NOTE: fazer-ai/projects#1252, from fullstack-master#874 (#867 and the P3 of #850). On a very
    // short window (a 1280x640 one at 400% zoom is 320x160 CSS px) the title, the body and the footer
    // do not fit, and with a long name with no spaces the title alone wraps into many lines. The
    // dialog itself then scrolls, so every action can be brought into view and clicked; on a window
    // of ordinary height nothing about it changes: the dialog does not scroll and its footer is on
    // screen without scrolling. The "New agent" dialog stands in for any dialog with a title, a body
    // and a footer.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: on a very short window the dialog scrolls to its actions, and on an ordinary one it does not scroll`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
        });
        const longName = `client-${"x".repeat(190)}`;
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          const cases = [
            {
              label: "320x160, long title",
              width: 320,
              height: 160,
              long: true,
            },
            {
              label: "640x320, long title",
              width: 640,
              height: 320,
              long: true,
            },
            { label: "320x160", width: 320, height: 160, long: false },
            {
              label: "375x667 phone, long title",
              width: 375,
              height: 667,
              long: true,
            },
            {
              label: "1280x860",
              width: 1280,
              height: MODAL_VIEWPORT,
              long: false,
            },
          ];
          for (const c of cases) {
            const page = await openAgentModal(context, origin);
            await page.setViewportSize({ width: c.width, height: c.height });
            if (c.long) {
              // NOTE: the title's text node only: React owns the element, not a text it never re-renders.
              await page.evaluate((name) => {
                const title = document.querySelector(
                  "[role='dialog'] h2",
                ) as HTMLElement;
                title.textContent = `Delete ${name}?`;
              }, longName);
            }
            await page.waitForTimeout(500);
            const dialogScrolls = await page.evaluate(() => {
              const dialog = document.querySelector(
                "[role='dialog'] [data-modal-scroll]",
              ) as HTMLElement;
              return dialog.scrollHeight > dialog.clientHeight + 1;
            });
            for (const name of ["Cancel", "Create agent"]) {
              const button = page
                .getByRole("dialog")
                .getByRole("button", { name, exact: true });
              await button.scrollIntoViewIfNeeded();
              const reachable = await button.evaluate((el) => {
                const rect = el.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                const inside =
                  rect.top >= 0 &&
                  rect.bottom <= window.innerHeight + 0.5 &&
                  rect.left >= 0 &&
                  rect.right <= window.innerWidth + 0.5;
                const hit = document.elementFromPoint(x, y);
                return inside && !!hit && (hit === el || el.contains(hit));
              });
              if (!reachable)
                found.push(`${c.label}: ${name} cannot be brought into view`);
            }
            // NOTE: where the dialog scrolls, its parts keep their natural height: a title or a body
            // squeezed into a scroll box of its own inside the scrolling dialog hides what is in it.
            if (dialogScrolls) {
              const squeezed = await page.evaluate(() =>
                [
                  ["title", "[role='dialog'] h2"],
                  ["body", "[role='dialog'] [data-modal-body]"],
                ]
                  .filter(([, selector]) => {
                    const el = document.querySelector(
                      selector as string,
                    ) as HTMLElement | null;
                    return !!el && el.scrollHeight > el.clientHeight + 1;
                  })
                  .map(([part]) => part),
              );
              for (const part of squeezed) {
                found.push(
                  `${c.label}: the ${part} scrolls inside the scrolling dialog`,
                );
              }
            }
            if (c.height >= MODAL_VIEWPORT && dialogScrolls) {
              found.push(
                `${c.label}: the dialog scrolls on an ordinary window`,
              );
            }
            await page.close();
          }
          // NOTE: review r1 of #1262. The discard confirmation is a dialog of its own, beside the
          // modal's content: with a name typed, Cancel opens it, and at 320x160 both of its answers
          // have to be reachable too. NOTE: fazer-ai/projects#1291 (review r6 of #1262). In Portuguese with the comfortable
          // density the two answers do not fit one row at 320px: they wrap, Discard below Keep
          // editing, and the dialog's scroll shows one row at a time, so the answer Shift+Tab wraps
          // around to starts out of view and only the dialog's own scroll to it brings it in.
          for (const words of [
            {
              language: "en",
              density: null,
              newAgent: "New agent",
              name: "Name",
              cancel: "Cancel",
              title: "Discard changes?",
              keep: "Keep editing",
              discard: "Discard",
            },
            {
              language: "pt-BR",
              density: "comfortable",
              newAgent: "Novo agente",
              name: "Nome",
              cancel: "Cancelar",
              title: "Descartar alterações?",
              keep: "Continuar editando",
              discard: "Descartar",
            },
          ]) {
            const at = `320x160 ${words.language} discard confirmation`;
            const local =
              words.language === "en"
                ? null
                : await (own ?? browser).newContext({
                    locale: "pt-BR",
                    viewport: { width: 1280, height: MODAL_VIEWPORT },
                  });
            if (local) {
              await local.addCookies([
                {
                  name: "projects_auth_token",
                  value: cookieValue,
                  url: origin,
                },
              ]);
              await local.addInitScript(
                (stored: { language: string; density: string | null }) => {
                  localStorage.setItem("@app:language", stored.language);
                  if (stored.density)
                    localStorage.setItem("@app:density", stored.density);
                },
                { language: words.language, density: words.density },
              );
            }
            const page = await (local ?? context).newPage();
            await page.goto(`${origin}/org/settings/agents`);
            await page
              .getByRole("button", { name: words.newAgent })
              .click({ timeout: 15_000 });
            await page.getByRole("dialog").waitFor({ timeout: 10_000 });
            await page.waitForTimeout(500);
            await page.setViewportSize({ width: 320, height: 160 });
            await page.waitForTimeout(500);
            const nameField = page
              .getByRole("dialog")
              .getByLabel(words.name)
              .first();
            await nameField.scrollIntoViewIfNeeded();
            await nameField.fill("Draft");
            const cancel = page
              .getByRole("dialog")
              .getByRole("button", { name: words.cancel, exact: true });
            await cancel.scrollIntoViewIfNeeded();
            await cancel.click();
            const confirm = page.getByRole("dialog", {
              name: words.title,
            });
            await confirm.waitFor({ timeout: 10_000 });
            await page.waitForTimeout(500);
            // NOTE: review r2 of #1262. The keyboard reaches both answers too: the one focused on open,
            // and the one Shift+Tab and Tab wrap around to, each in view when it takes the focus.
            const focusedAnswer = () =>
              page.evaluate(() => {
                const dialog = document.querySelector(
                  "[data-discard-dialog]",
                ) as HTMLElement;
                const el = document.activeElement as HTMLElement | null;
                if (!el || !dialog.contains(el))
                  return { name: "nothing in the dialog", inView: false };
                const r = el.getBoundingClientRect();
                const d = dialog.getBoundingClientRect();
                return {
                  name: el.textContent?.trim() ?? "",
                  inView:
                    r.top >= Math.max(d.top, 0) - 0.5 &&
                    r.bottom <= Math.min(d.bottom, window.innerHeight) + 0.5,
                };
              });
            for (const [step, key, expected] of [
              ["on open", null, words.keep],
              ["Shift+Tab", "Shift+Tab", words.discard],
              ["Tab", "Tab", words.keep],
            ] as const) {
              if (key) await page.keyboard.press(key);
              const focused = await focusedAnswer();
              if (focused.name !== expected)
                found.push(
                  `${at}, ${step}: focus on "${focused.name}", not ${expected}`,
                );
              if (!focused.inView)
                found.push(`${at}, ${step}: "${focused.name}" out of view`);
            }
            for (const name of [words.keep, words.discard]) {
              const button = confirm.getByRole("button", { name, exact: true });
              await button.scrollIntoViewIfNeeded();
              const reachable = await button.evaluate((el) => {
                const rect = el.getBoundingClientRect();
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                const inside =
                  rect.top >= 0 &&
                  rect.bottom <= window.innerHeight + 0.5 &&
                  rect.left >= 0 &&
                  rect.right <= window.innerWidth + 0.5;
                const hit = document.elementFromPoint(x, y);
                return inside && !!hit && (hit === el || el.contains(hit));
              });
              if (!reachable)
                found.push(`${at}: ${name} cannot be brought into view`);
            }
            await page.close();
            await local?.close();
          }
        } finally {
          await context.close();
          await own?.close();
        }
        expect(found).toEqual([]);
      },
      120_000,
    );

    // NOTE: fazer-ai/projects#1292. On a short window the quick capture's project picker is taller
    // than the dialog and than the room beside its trigger: it was clipped by the dialog that
    // scrolled, and its top, the search field, sat past the window's edge. And at 320px the two
    // answers of the deletion's confirmation do not fit one row, and the first one left the screen.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: a picker in a dialog is whole on a short window, and a footer's buttons stay on a narrow one`,
      async () => {
        const cookieValue = await modalSession();
        const cookie = `projects_auth_token=${cookieValue}`;
        // NOTE: only an owner is offered to cancel the deletion.
        await prisma.organizationMember.updateMany({
          where: { user: { email: "ana@example.com" } },
          data: { role: "owner" },
        });
        for (let i = 1; i <= 14; i++) {
          await post(cookie, "/api/v1/projects", { title: `Project ${i}` });
        }
        const found: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        // NOTE: a request the service worker makes does not reach `page.route` below.
        const context = await (own ?? browser).newContext({
          locale: "pt-BR",
          serviceWorkers: "block",
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          await context.addInitScript(() => {
            localStorage.setItem("@app:language", "pt-BR");
            localStorage.setItem("@app:density", "comfortable");
          });
          // NOTE: the center of each element, once inside the window, has to be the element itself.
          const hidden = (page: Page, selector: string) =>
            page.evaluate(
              (css) =>
                [...document.querySelectorAll<HTMLElement>(css)]
                  .filter((el) => {
                    const r = el.getBoundingClientRect();
                    const hit = document.elementFromPoint(
                      r.left + r.width / 2,
                      r.top + r.height / 2,
                    );
                    return !(
                      r.top >= -0.5 &&
                      r.left >= -0.5 &&
                      r.right <= window.innerWidth + 0.5 &&
                      r.bottom <= window.innerHeight + 0.5 &&
                      !!hit &&
                      el.contains(hit)
                    );
                  })
                  .map((el) => el.textContent || el.tagName),
              selector,
            );
          for (const [width, height] of [
            [800, 480],
            [800, 360],
          ] as const) {
            const page = await context.newPage();
            await page.setViewportSize({ width, height });
            await page.goto(`${origin}/org`);
            // NOTE: the header's button and not the `n` key, which on a slow machine can come before
            // the shortcut listens. And the capture's own read of the projects has to land before the
            // picker opens: one opened earlier lists nothing until something is typed.
            const open = page
              .getByRole("button", { name: "Nova tarefa" })
              .first();
            await open.waitFor({ timeout: 30_000 });
            await page.waitForLoadState("networkidle");
            const projects = page.waitForResponse(
              (response) => response.url().includes("/api/v1/projects/tree"),
              { timeout: 30_000 },
            );
            await open.click();
            await projects;
            const dialog = page.getByRole("dialog").first();
            await dialog.waitFor({ timeout: 10_000 });
            await page.waitForTimeout(500);
            await dialog.getByRole("button", { name: "Pessoal" }).click();
            await page
              .getByRole("option", { name: "Project 1", exact: true })
              .waitFor({ timeout: 10_000 });
            await page.waitForTimeout(300);
            const popper = "[data-radix-popper-content-wrapper]";
            for (const part of [
              popper,
              `${popper} input`,
              `${popper} [role='option']:first-child`,
            ]) {
              for (const what of await hidden(page, part)) {
                found.push(`${width}x${height}: ${part} out of reach: ${what}`);
              }
            }
            const last = page.getByRole("option").last();
            await last.scrollIntoViewIfNeeded();
            for (const what of await hidden(
              page,
              `${popper} [role='option']:last-child`,
            )) {
              found.push(`${width}x${height}: last option hidden: ${what}`);
            }
            const closed = async () => {
              await page.keyboard.press("Escape");
              await page
                .locator(popper)
                .waitFor({ state: "detached", timeout: 10_000 });
            };
            await closed();
            for (const chip of ["Data", "Repetir"]) {
              await dialog.getByRole("button", { name: chip }).click();
              await page.locator(popper).waitFor({ timeout: 10_000 });
              await page.waitForTimeout(300);
              for (const what of await hidden(page, popper)) {
                found.push(`${width}x${height}: ${chip} out of reach: ${what}`);
              }
              // NOTE: the focus wraps from the first control to the last, which Radix does not
              // scroll to.
              await page.keyboard.press("Shift+Tab");
              await page.waitForTimeout(100);
              for (const what of await hidden(page, `${popper} :focus`)) {
                found.push(`${width}x${height}: ${chip} focus hidden: ${what}`);
              }
              await closed();
            }
            // NOTE: the line's own suggestions, reached by the arrows up to the last one.
            await dialog.locator("input").first().pressSequentially("x #proj");
            await page.getByRole("option").first().waitFor({ timeout: 10_000 });
            await page.keyboard.press("ArrowUp");
            await page.waitForTimeout(300);
            for (const what of await hidden(
              page,
              `${popper} [role='listbox'], ${popper} [aria-selected='true']`,
            )) {
              found.push(`${width}x${height}: suggestions cut: ${what}`);
            }
            await page.close();
          }
          const page = await context.newPage();
          await page.setViewportSize({ width: 320, height: 640 });
          await page.route("**/api/v1/organization/deletion*", (route) =>
            route.fulfill({
              json: {
                available: true,
                canManage: true,
                communityGrant: false,
                deletion: {
                  id: "1",
                  dueAt: "2027-01-20T12:00:00.000Z",
                  requestedAt: "2026-12-21T12:00:00.000Z",
                  requestedBy: null,
                  via: "owner",
                },
              },
            }),
          );
          await page.goto(`${origin}/org/settings/organization`);
          await page
            .getByRole("button", { name: "Cancelar exclusão" })
            .click({ timeout: 15_000 });
          await page.getByRole("dialog").waitFor({ timeout: 10_000 });
          await page.waitForTimeout(500);
          for (const what of await hidden(page, "[role='dialog'] button")) {
            found.push(`320x640: "${what}" out of reach`);
          }
          await page.close();
        } finally {
          await context.close();
          await own?.close();
        }
        expect(found).toEqual([]);
      },
      120_000,
    );

    // NOTE: fazer-ai/projects#1252, from fullstack-master#874, the focus half. Opened on an ordinary
    // window and shrunk to 320x160 without reopening, the dialog scrolls; Radix moves the focus with
    // `preventScroll` when Tab wraps around (Shift+Tab from the first control to the last, Tab from
    // the last back to the first), so without the dialog scrolling to it the focused control lands
    // out of sight. "Create agent" is disabled on an empty form, so Cancel is the last control.
    test.skipIf(!browserInstalled || !engine.installed)(
      `${engine.name}: on a very short window the dialog scrolls to the control the keyboard focuses, both ways around`,
      async () => {
        const cookieValue = await modalSession();
        const found: string[] = [];
        const own = engine.name === "chromium" ? null : await engine.launch();
        const context = await (own ?? browser).newContext({
          locale: "en-US",
          viewport: { width: 1280, height: MODAL_VIEWPORT },
        });
        try {
          await context.addCookies([
            { name: "projects_auth_token", value: cookieValue, url: origin },
          ]);
          const page = await openAgentModal(context, origin);
          await page.setViewportSize({ width: 320, height: 160 });
          await page.waitForTimeout(500);
          const focusedInView = () =>
            page.evaluate(() => {
              const dialog = document.querySelector(
                "[role='dialog']",
              ) as HTMLElement;
              const el = document.activeElement as HTMLElement | null;
              if (!el || el === dialog || !dialog.contains(el))
                return { name: "nothing in the dialog", inView: false };
              const r = el.getBoundingClientRect();
              const d = dialog.getBoundingClientRect();
              const inView =
                r.top >= Math.max(d.top, 0) - 0.5 &&
                r.bottom <= Math.min(d.bottom, window.innerHeight) + 0.5 &&
                r.left >= Math.max(d.left, 0) - 0.5 &&
                r.right <= Math.min(d.right, window.innerWidth) + 0.5;
              const name =
                el.getAttribute("aria-label") || el.textContent?.trim() || "";
              return { name, inView };
            });
          const dialogScrolls = await page.evaluate(() => {
            const dialog = document.querySelector(
              "[role='dialog'] [data-modal-scroll]",
            ) as HTMLElement;
            return dialog.scrollHeight > dialog.clientHeight + 1;
          });
          if (!dialogScrolls)
            found.push("the dialog does not scroll at 320x160");
          await page
            .getByRole("dialog")
            .getByRole("button", { name: "Close", exact: true })
            .focus();
          await page.keyboard.press("Shift+Tab");
          const last = await focusedInView();
          if (last.name !== "Cancel")
            found.push(
              `Shift+Tab from Close went to "${last.name}", not around to Cancel`,
            );
          if (!last.inView)
            found.push(`Shift+Tab around to "${last.name}": out of view`);
          // NOTE: where a reader who scrolled down to Cancel stands, so the Tab around to the header
          // is measured on its own and not on what the Shift+Tab left behind.
          await page.evaluate(() => {
            const dialog = document.querySelector(
              "[role='dialog'] [data-modal-scroll]",
            ) as HTMLElement;
            dialog.scrollTop = dialog.scrollHeight;
          });
          await page.keyboard.press("Tab");
          const first = await focusedInView();
          if (first.name !== "Close")
            found.push(
              `Tab from Cancel went to "${first.name}", not around to Close`,
            );
          if (!first.inView)
            found.push(`Tab around to "${first.name}": out of view`);
          // NOTE: the focus that enters from outside the dialog is left where it lands: scrolling to
          // Close, which sits halfway down a long title, would hide where the title starts.
          const enteredFromOutside = await page.evaluate(
            (name) => {
              const dialog = document.querySelector(
                "[role='dialog'] [data-modal-scroll]",
              ) as HTMLElement;
              (dialog.querySelector("h2") as HTMLElement).textContent =
                `Delete ${name}?`;
              dialog.scrollTop = 0;
              (document.activeElement as HTMLElement | null)?.blur();
              const close = dialog.querySelector(
                "button[aria-label='Close']",
              ) as HTMLElement;
              close.focus({ preventScroll: true });
              return {
                focused: document.activeElement === close,
                scrollTop: dialog.scrollTop,
              };
            },
            `client-${"x".repeat(190)}`,
          );
          if (!enteredFromOutside.focused)
            found.push("Close did not take the focus from outside");
          if (enteredFromOutside.scrollTop !== 0)
            found.push(
              `focus from outside scrolled the dialog to ${enteredFromOutside.scrollTop}`,
            );
          // NOTE: a press in a text field focuses it without scrolling the dialog, which would move
          // the text under the caret.
          const field = await page.evaluate(() => {
            const dialog = document.querySelector(
              "[role='dialog'] [data-modal-scroll]",
            ) as HTMLElement;
            const body = dialog.querySelector(
              "[data-modal-body]",
            ) as HTMLElement;
            const textarea = document.createElement("textarea");
            textarea.setAttribute("data-layout-probe", "");
            textarea.rows = 4;
            body.appendChild(textarea);
            (document.activeElement as HTMLElement | null)?.blur();
            dialog
              .querySelector<HTMLElement>("button[aria-label='Close']")
              ?.focus({ preventScroll: true });
            const r = textarea.getBoundingClientRect();
            const d = dialog.getBoundingClientRect();
            dialog.scrollTop += r.bottom - d.bottom - r.height / 2;
            const after = textarea.getBoundingClientRect();
            return {
              x: after.left + after.width / 2,
              y: after.top + 3,
              scrollTop: dialog.scrollTop,
            };
          });
          await page.mouse.move(field.x, field.y);
          await page.mouse.down();
          const afterField = await page.evaluate(() => {
            const dialog = document.querySelector(
              "[role='dialog'] [data-modal-scroll]",
            ) as HTMLElement;
            return {
              focused: document.activeElement?.matches(
                "textarea[data-layout-probe]",
              ),
              scrollTop: dialog.scrollTop,
            };
          });
          await page.mouse.up();
          if (!afterField.focused)
            found.push("the press did not focus the text field");
          if (afterField.scrollTop !== field.scrollTop)
            found.push(
              `a press in the text field scrolled the dialog from ${field.scrollTop} to ${afterField.scrollTop}`,
            );
          await page.close();
        } finally {
          await context.close();
          await own?.close();
        }
        expect(found).toEqual([]);
      },
      120_000,
    );
  }

  // NOTE: fazer-ai/projects#275. A toast paints above every modal (`--z-toast`) but is a Radix
  // layer of its own, and a layer older than a modal one gets an inline `pointer-events: none`:
  // measured, a toast on screen when the task panel opened (the update notice, the Undo of a
  // completion made on the list), or when a second dialog opened over the panel, let every click
  // through to what was under it, and one raised after the top dialog opened did not. So each toast
  // here is older than the dialog it is clicked over. The clicks are the mouse's own, at the
  // button's coordinates: a locator's click would wait on the hit test instead of failing on it.
  async function toastScene() {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
      role: "ADMIN",
    });
    if (!origin) origin = await bootServer();
    const cookie = await sessionCookieFor(ana);
    const me = (await call(cookie, "/api/v1/me")) as { user: { id: string } };
    const source = await post(cookie, "/api/v1/tasks", {
      title: "Toast source",
      assigneeIds: [me.user.id],
    });
    const target = await post(cookie, "/api/v1/tasks", {
      title: "Toast target",
      assigneeIds: [me.user.id],
    });
    const context = await browser.newContext({
      viewport: { width: TOAST_WIDTHS[0] ?? 1440, height: 860 },
    });
    await context.addCookies([
      {
        name: "projects_auth_token",
        value: cookie.slice(cookie.indexOf("=") + 1),
        url: origin,
      },
    ]);
    await context.route(
      (url) => url.origin !== new URL(origin).origin,
      (route) => route.abort(),
    );
    const page = await context.newPage();
    await throttleCpu(context, page);
    const dialogs = page.locator('[role="dialog"]');
    const toast = page.locator(TOAST);
    const settled = () =>
      page.waitForFunction(() =>
        document
          .getAnimations()
          .every((animation) => animation.playState !== "running"),
      );
    const doneAt = async (id: string) =>
      ((await call(cookie, `/api/v1/tasks/${id}`)) as { doneAt: string | null })
        .doneAt;
    const reset = async () => {
      for (const task of [source, target]) {
        if (await doneAt(task.id)) {
          await post(cookie, `/api/v1/tasks/${task.id}/reopen`, {});
        }
      }
    };
    return {
      context,
      page,
      dialogs,
      toast,
      settled,
      source,
      target,
      doneAt,
      // NOTE: the list with both tasks open on it, whatever the step before left done, and the
      // pointer recorder on the new document.
      list: async () => {
        await reset();
        await page.goto(`${origin}/minhas`);
        // NOTE: the row is the list having loaded; no ceiling of its own, as the panel's (#316).
        await page
          .locator("main")
          .getByRole("link", { name: "Toast target" })
          .first()
          .waitFor({ timeout: 0 });
        await page.waitForLoadState("networkidle");
        await page.evaluate(recordToastPointer);
      },
      // NOTE: completed on its row, so its Undo toast is on screen before the panel opens. `held`
      // is false for a test about the toast's own timer.
      completeOnList: async ({ held = true } = {}) => {
        if (held) await page.evaluate(holdNextToast);
        await page
          .locator("main")
          .getByRole("checkbox", { name: "Complete Toast source" })
          .click();
        await toast.locator("button", { hasText: "Undo" }).waitFor();
      },
      openPanel: async () => {
        await page
          .locator("main")
          .getByRole("link", { name: "Toast target" })
          .first()
          .click();
        await taskPanelLoaded(page, target.id);
        await inLoadedPanel(
          dialogs.locator("button", { hasText: "Move to" }),
          '"Move to"',
        );
      },
      // NOTE: the panel on its own address, the task completed in it, then the move dialog over
      // it: the toast is older than the dialog on top. With a dialog stacked the panel is out of
      // the accessibility tree, so it is read by text.
      completeInPanelThenStack: async () => {
        await reset();
        await page.goto(`${origin}/t/${target.id}`);
        await taskPanelLoaded(page, target.id);
        await inLoadedPanel(
          dialogs.first().locator("button", { hasText: /^Complete$/ }),
          '"Complete"',
        );
        await page.waitForLoadState("networkidle");
        await page.evaluate(recordToastPointer);
        await page.evaluate(holdNextToast);
        await dialogs
          .first()
          .locator("button", { hasText: /^Complete$/ })
          .click();
        await toast.locator("button", { hasText: "Undo" }).waitFor();
        await dialogs.first().locator("button", { hasText: "Move to" }).click();
        await dialogs.nth(1).waitFor();
      },
      // NOTE: a real press at the middle of `selector` inside the toast, and what it hit. An empty
      // list means the toast took the whole gesture.
      press: async (selector: string, label: string): Promise<string[]> => {
        await settled();
        const box = await toast.locator(selector).first().boundingBox();
        if (!box) return [`${label}: no ${selector} in a toast on screen`];
        await page.evaluate(clearToastPointer);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        const hits = await page.evaluate(readToastPointer);
        const problems = hits
          .filter((hit) => !hit.inToast)
          .map((hit) => `${label}: the ${hit.type} landed on ${hit.on}`);
        for (const type of ["pointerdown", "pointerup", "click"]) {
          if (!hits.some((hit) => hit.type === type)) {
            problems.push(`${label}: no ${type} was dispatched`);
          }
        }
        return problems;
      },
      // NOTE: closed, by the state Radix sets when the toast closes, not by its node leaving: the
      // exit animation is the page's to run, and a slow runner stretches it (#316). After a press
      // that reached the toast (`reached`) it must close, and that is waited on with no ceiling of
      // its own, like the panel's open; after one that did not, it is read as it is, at once.
      gone: async (label: string, reached?: boolean): Promise<string[]> => {
        const open = page.locator(`${TOAST}[data-state="open"]`).first();
        if (reached === false) {
          return (await open.count()) > 0
            ? [`${label}: the toast is still on screen`]
            : [];
        }
        return open
          .waitFor({ state: "detached", timeout: reached ? 0 : 3000 })
          .then(
            () => [],
            () => [`${label}: the toast is still on screen`],
          );
      },
      // NOTE: waits on the write the toast's action makes, read back from the API.
      until: async (
        read: () => Promise<boolean>,
        label: string,
      ): Promise<string[]> => {
        for (let attempt = 0; attempt < 50; attempt++) {
          if (await read()) return [];
          await page.waitForTimeout(100);
        }
        return [label];
      },
    };
  }

  // NOTE: fazer-ai/projects#1488. The last option of a picker that reached the corner was under the
  // refusal's toast.
  test.skipIf(!browserInstalled)(
    "a toast raised over an open picker stands clear of it, whole and with its close button, and the picker stays put",
    async () => {
      const scene = await toastScene();
      const { page, toast, target } = scene;
      try {
        for (const width of TOAST_WIDTHS) {
          await page.setViewportSize({ width, height: 1200 });
          await page.goto(`${origin}/t/${target.id}`);
          await taskPanelLoaded(page, target.id);
          await page.route("**/api/v1/tasks", (route) =>
            route.request().method() === "POST"
              ? route.fulfill({ status: 422, json: { error: "Refused here" } })
              : route.continue(),
          );
          await page.getByRole("tab", { name: /Links/ }).click();
          await page.getByRole("button", { name: "Add link" }).click();
          const picker = page.locator("[data-radix-popper-content-wrapper]");
          await picker.getByRole("combobox").fill("Nothing has this name");
          const create = picker.getByRole("option", { name: /Create task/ });
          await create.waitFor();
          await scene.settled();
          // NOTE: the window ends just under the picker, where the toasts are.
          const tall = await picker.boundingBox();
          if (!tall) throw new Error("no picker on screen");
          const height = Math.ceil(tall.y + tall.height) + 12;
          await page.setViewportSize({ width, height });
          await page.evaluate(
            () => new Promise((done) => requestAnimationFrame(done)),
          );
          const before = await picker.boundingBox();
          await create.click();
          await toast.filter({ hasText: "Refused here" }).waitFor();
          await scene.settled();
          const box = await picker.boundingBox();
          const notice = await toast.boundingBox();
          if (!box || !notice) throw new Error("no picker or no toast");
          expect(box, `the picker moved @${width}px`).toEqual(
            before as NonNullable<typeof before>,
          );
          expect(
            notice.y + notice.height <= box.y ||
              notice.y >= box.y + box.height ||
              notice.x >= box.x + box.width ||
              notice.x + notice.width <= box.x,
            `the toast (${notice.y} to ${notice.y + notice.height}) covers the picker (${box.y} to ${box.y + box.height}) @${width}px`,
          ).toBe(true);
          expect(notice.y).toBeGreaterThanOrEqual(0);
          expect(notice.y + notice.height).toBeLessThanOrEqual(height);
          await toast.locator("button[aria-label='Dismiss']").click();
          await toast.first().waitFor({ state: "detached", timeout: 0 });
          expect(await picker.count()).toBe(1);
          await page.unroute("**/api/v1/tasks");
        }
      } finally {
        await scene.context.close();
      }
    },
    120000,
  );

  // NOTE: fazer-ai/projects#1488. Real history: the discard guard keeps an entry of its own over the
  // panel's while something is being written.
  test.skipIf(!browserInstalled)(
    "the address of a task created offline becomes its number under a draft, and Back asks, stays and leaves as before",
    async () => {
      const scene = await toastScene();
      const { page, context, dialogs } = scene;
      const path = () => new URL(page.url()).pathname;
      try {
        await scene.list();
        const view = path();
        await context.setOffline(true);
        await page.getByRole("button", { name: "New task" }).first().click();
        await dialogs.locator("input").first().fill("Made with no connection");
        await page.keyboard.press("Enter");
        const row = page
          .locator("main")
          .getByRole("link", { name: "Made with no connection" })
          .first();
        await row.waitFor({ state: "attached" });
        if (await dialogs.count()) await page.keyboard.press("Escape");
        await row.click();
        await page.waitForURL(/\/t\/offline-/);
        const entries = await page.evaluate(() => history.length);
        await dialogs
          .first()
          .getByRole("button", { name: "Add a description" })
          .click();
        await page.keyboard.type("half a thought");
        await context.setOffline(false);
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page.waitForURL(/\/t\/\d+$/);
        const address = path();
        const text = page.getByText("half a thought").first();
        expect(await text.isVisible()).toBe(true);
        // NOTE: one more, the guard's own.
        expect(await page.evaluate(() => history.length)).toBe(entries + 1);

        await page.goBack();
        await page.getByRole("button", { name: "Keep editing" }).click();
        await page.waitForFunction((now) => location.pathname === now, address);
        expect(await text.isVisible()).toBe(true);

        await page.goBack();
        await page
          .getByRole("button", { name: "Discard", exact: true })
          .click();
        await page.waitForFunction((now) => location.pathname === now, view);
        await page.goForward();
        await page.waitForFunction((now) => location.pathname === now, address);
      } finally {
        await scene.context.close();
      }
    },
    120000,
  );

  // NOTE: the router keeps one location object for an entry it never wrote, so nothing it renders says
  // that the guard's entry came off.
  test.skipIf(!browserInstalled)(
    "the address opened directly keeps the number once the draft is saved",
    async () => {
      const scene = await toastScene();
      const { page, context, dialogs } = scene;
      try {
        await scene.list();
        await context.setOffline(true);
        await page.getByRole("button", { name: "New task" }).first().click();
        await dialogs.locator("input").first().fill("Opened directly");
        await page.keyboard.press("Enter");
        const row = page
          .locator("main")
          .getByRole("link", { name: "Opened directly" })
          .first();
        await row.waitFor({ state: "attached" });
        const href = await row.getAttribute("href");
        // NOTE: the page can be read again, and the create still gets no answer.
        await context.route("**/api/v1/tasks", (route) =>
          route.request().method() === "POST"
            ? route.abort()
            : route.continue(),
        );
        await context.setOffline(false);
        await page.goto(`${origin}${href}`);
        await dialogs
          .first()
          .getByRole("button", { name: "Add a description" })
          .click();
        await page.keyboard.type("half a thought");
        await context.unroute("**/api/v1/tasks");
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await page.waitForURL(/\/t\/\d+$/);
        const address = new URL(page.url()).pathname;
        await dialogs
          .first()
          .getByRole("button", { name: "Save", exact: true })
          .click();
        // NOTE: the entry itself, which the router writes with a key, and not the guard's over it.
        await page.waitForFunction((now) => {
          const state = history.state as Record<string, unknown> | null;
          return (
            location.pathname === now &&
            !state?.__unsavedBackGuard &&
            !!state?.key
          );
        }, address);
      } finally {
        await scene.context.close();
      }
    },
    120000,
  );

  test.skipIf(!browserInstalled)(
    "a toast over the task panel, and over a dialog stacked on it, takes the click on its action and on its close button",
    async () => {
      const scene = await toastScene();
      const { page, dialogs, source, target } = scene;
      const found: string[] = [];
      const open = async (label: string, expected: number) => {
        const count = await dialogs.count();
        if (count !== expected) {
          found.push(`${label}: ${count} dialogs open, expected ${expected}`);
        }
      };
      try {
        for (const width of TOAST_WIDTHS) {
          await page.setViewportSize({ width, height: 860 });

          let label = `Undo over the panel @${width}px`;
          let hit: string[];
          await scene.list();
          await scene.completeOnList();
          await scene.openPanel();
          hit = await scene.press("button:text-is('Undo')", label);
          found.push(...hit);
          found.push(
            ...(await scene.until(
              async () => (await scene.doneAt(source.id)) === null,
              `${label}: the completion was not undone`,
            )),
          );
          found.push(...(await scene.gone(label, hit.length === 0)));
          await open(label, 1);

          label = `Dismiss over the panel @${width}px`;
          await scene.list();
          await scene.completeOnList();
          await scene.openPanel();
          hit = await scene.press("button[aria-label='Dismiss']", label);
          found.push(...hit);
          found.push(...(await scene.gone(label, hit.length === 0)));
          if ((await scene.doneAt(source.id)) === null) {
            found.push(`${label}: the completion was undone`);
          }
          await open(label, 1);

          label = `Undo over a dialog on the panel @${width}px`;
          await scene.completeInPanelThenStack();
          hit = await scene.press("button:text-is('Undo')", label);
          found.push(...hit);
          found.push(
            ...(await scene.until(
              async () => (await scene.doneAt(target.id)) === null,
              `${label}: the completion was not undone`,
            )),
          );
          found.push(...(await scene.gone(label, hit.length === 0)));
          await open(label, 2);

          label = `Dismiss over a dialog on the panel @${width}px`;
          await scene.completeInPanelThenStack();
          hit = await scene.press("button[aria-label='Dismiss']", label);
          found.push(...hit);
          found.push(...(await scene.gone(label, hit.length === 0)));
          if ((await scene.doneAt(target.id)) === null) {
            found.push(`${label}: the completion was undone`);
          }
          await open(label, 2);
        }
      } finally {
        await scene.context.close();
      }
      expect(found).toEqual([]);
    },
    // NOTE: a ceiling on a hang, not a budget (#316): the waits inside have none of their own, and
    // under LAYOUT_CPU_THROTTLE=60 the whole test took 300 to 510 s.
    600_000,
  );

  // NOTE: the rest of what a toast does with the pointer, under the panel: moving over it pauses
  // its timer (Radix says so on the viewport, `toast.viewportPause`, so nothing here waits a
  // duration out), a click on it is not a click outside a popover open in the panel, and a drag to
  // the right dismisses it. Then the keyboard with no modal open, as before: F8, Tab, Escape.
  test.skipIf(!browserInstalled)(
    "a toast over the task panel pauses under the pointer, leaves a popover in the panel open and swipes away",
    async () => {
      const scene = await toastScene();
      const { page, dialogs, toast, source } = scene;
      const found: string[] = [];
      // NOTE: by its own button: the popover opened below is a `role="dialog"` too.
      const panel = dialogs.locator("button", { hasText: "Move to" });
      try {
        await scene.list();
        await scene.completeOnList({ held: false });
        await scene.openPanel();
        await page.evaluate(() => {
          const w = window as unknown as { __toastTimer: string[] };
          w.__toastTimer = [];
          const viewport = document.querySelector("ol[tabindex]");
          for (const type of ["toast.viewportPause", "toast.viewportResume"]) {
            viewport?.addEventListener(type, () => w.__toastTimer.push(type));
          }
        });
        const timer = () =>
          page.evaluate(
            () =>
              (window as unknown as { __toastTimer: string[] }).__toastTimer,
          );
        await dialogs
          .first()
          .getByRole("button", { name: "Label", exact: true })
          .click();
        const picker = page.getByRole("combobox", { name: "Labels" });
        await picker.waitFor();
        await scene.settled();
        const box = await toast.first().boundingBox();
        if (!box) throw new Error("the Undo toast left before it was measured");
        // NOTE: on the message, clear of both buttons.
        const x = box.x + box.width / 3;
        const y = box.y + box.height / 2;

        await page.mouse.move(x, y, { steps: 4 });
        if (!(await timer()).includes("toast.viewportPause")) {
          found.push("the pointer over the toast did not pause its timer");
        }
        await page.mouse.move(x, 200, { steps: 4 });
        if (!(await timer()).includes("toast.viewportResume")) {
          found.push("the pointer leaving the toast did not resume its timer");
        }

        found.push(
          ...(await scene.press("div, span", "a click on the message")),
        );
        if (!(await picker.isVisible())) {
          found.push("a click on the toast closed the popover in the panel");
        }
        if ((await panel.count()) !== 1) {
          found.push("a click on the toast closed the panel");
        }

        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + 160, y, { steps: 8 });
        await page.mouse.up();
        found.push(...(await scene.gone("a drag to the right")));
        if ((await scene.doneAt(source.id)) === null) {
          found.push("the drag undid the completion");
        }
        if ((await panel.count()) !== 1) {
          found.push("the drag closed the panel");
        }

        await scene.list();
        await scene.completeOnList();
        await page.keyboard.press("F8");
        const focused = () =>
          page.evaluate(() => document.activeElement?.tagName ?? "");
        if ((await focused()) !== "OL") {
          found.push(`F8 moved the focus to ${await focused()}`);
        }
        await page.keyboard.press("Tab");
        if ((await focused()) !== "LI") {
          found.push(
            `Tab from the viewport moved the focus to ${await focused()}`,
          );
        }
        await page.keyboard.press("Escape");
        found.push(...(await scene.gone("Escape on the focused toast")));
      } finally {
        await scene.context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#276. The same toasts by keyboard alone, with a modal trapping the focus:
  // one on screen before the panel opened (the panel is the topmost Radix layer), then one raised in
  // the panel under a dialog stacked on it. F8 reaches the region, Tab the Undo, Enter runs it, and
  // Escape closes the toast; every way out hands the focus back to the dialog on top, which stays.
  test.skipIf(!browserInstalled)(
    "a toast over the task panel is reached by keyboard, and leaving it returns to the dialog",
    async () => {
      const scene = await toastScene();
      const { page, source } = scene;
      const found: string[] = [];
      const focus = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          const dialogs = Array.from(
            document.querySelectorAll('[role="dialog"]'),
          );
          return {
            tag: el?.tagName ?? "",
            text: (el?.textContent ?? "").trim().slice(0, 20),
            dialog: dialogs.findIndex((d) => d.contains(el)),
            dialogs: dialogs.filter(
              (d) => d.getAttribute("data-state") === "open",
            ).length,
          };
        });
      try {
        await scene.list();
        await scene.completeOnList();
        await scene.openPanel();
        await scene.settled();
        const start = await focus();
        if (start.dialog !== 0) {
          found.push(
            `the panel did not hold the focus: ${JSON.stringify(start)}`,
          );
        }

        await page.keyboard.press("F8");
        let at = await focus();
        if (at.tag !== "OL")
          found.push(`F8 over the panel focused ${JSON.stringify(at)}`);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        at = await focus();
        if (at.text !== "Undo")
          found.push(`Tab, Tab focused ${JSON.stringify(at)}`);
        await page.keyboard.press("Enter");
        found.push(...(await scene.gone("Enter on Undo")));
        found.push(
          ...(await scene.until(
            async () => (await scene.doneAt(source.id)) === null,
            "Enter on Undo",
          )),
        );
        at = await focus();
        if (at.dialog !== 0 || at.dialogs !== 1) {
          found.push(`after Undo the focus is ${JSON.stringify(at)}`);
        }

        await scene.completeInPanelThenStack();
        await scene.settled();
        await page.keyboard.press("F8");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        at = await focus();
        if (at.text !== "Undo") {
          found.push(
            `over the stacked dialog, F8, Tab, Tab focused ${JSON.stringify(at)}`,
          );
        }
        await page.keyboard.press("Escape");
        found.push(...(await scene.gone("Escape on Undo")));
        at = await focus();
        if (at.dialog !== 1 || at.dialogs !== 2) {
          found.push(`after Escape the focus is ${JSON.stringify(at)}`);
        }
      } finally {
        await scene.context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: Codex r11 on #346. At the list's edges Radix moves the focus to one of its proxies and
  // leaves the key alone; the dialog's trap takes the focus back to its field, and the browser's own
  // Tab then ran from there and moved it one field on. Only a real browser does that native step.
  test.skipIf(!browserInstalled)(
    "Tab past the last toast button and Shift+Tab out of the list land on the dialog's field, not the next one",
    async () => {
      const scene = await toastScene();
      const { page } = scene;
      const found: string[] = [];
      const where = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          return {
            marked: !!el?.hasAttribute("data-before-f8"),
            inList: !!el?.closest("ol"),
            tag: el?.tagName ?? "",
            text: (el?.textContent ?? "").trim().slice(0, 20),
            label: el?.getAttribute("aria-label") ?? "",
          };
        });
      try {
        await scene.list();
        await scene.completeOnList();
        await scene.openPanel();
        await scene.settled();
        // NOTE: the dialog's element holding the focus before each F8, where leaving must land.
        const mark = () =>
          page.evaluate(() => {
            for (const el of document.querySelectorAll("[data-before-f8]")) {
              el.removeAttribute("data-before-f8");
            }
            const el = document.activeElement;
            if (!el?.closest('[role="dialog"]')) return false;
            el.setAttribute("data-before-f8", "");
            return true;
          });
        if (!(await mark())) found.push("the panel did not hold the focus");

        await page.keyboard.press("F8");
        let at = await where();
        let presses = 0;
        while (at.inList && presses < 8) {
          await page.keyboard.press("Tab");
          presses++;
          at = await where();
        }
        if (!at.marked) {
          found.push(
            `Tab past the last toast button focused ${JSON.stringify(at)}`,
          );
        }

        if (!(await mark())) found.push("the panel lost the focus after Tab");
        await page.keyboard.press("F8");
        at = await where();
        if (at.tag !== "OL")
          found.push(`F8 again focused ${JSON.stringify(at)}`);
        await page.keyboard.press("Shift+Tab");
        at = await where();
        if (!at.marked) {
          found.push(`Shift+Tab out of the list focused ${JSON.stringify(at)}`);
        }
      } finally {
        await scene.context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: Codex r12 on #346. The dialog's element the focus came from can stop taking it while the
  // focus is in the toasts (disabled by a save, removed by a reload). Leaving the list by Tab then
  // found nothing for the trap to restore, and the focus stayed on Radix's invisible proxy, from
  // where the browser's own Tab left the dialog. Both directions must still land in the dialog.
  // NOTE: Codex r1 on fazer-ai/projects#398. Today under a layout that fills the page, with a full
  // list of what waits on me above the board and a full one of what I wait on, open, under it: the
  // columns and the chart keep a useful height of their own, whatever the two lists take.
  test.skipIf(!browserInstalled)(
    "Today's Kanban and Gantt keep their own height between two full review lists",
    async () => {
      const ana = await createHuman({
        email: "ana.tall@example.com",
        handle: "ana-tall",
        name: "Ana",
      });
      const bia = await createHuman({
        email: "bia.tall@example.com",
        handle: "bia-tall",
        name: "Bia",
      });
      if (!origin) origin = await bootServer();
      const cookie = await sessionCookieFor(ana);
      const biaCookie = await sessionCookieFor(bia);
      const project = await post(cookie, "/api/v1/projects", {
        title: "Tall lists",
      });
      await post(cookie, `/api/v1/projects/${project.id}/members`, {
        userId: bia.id.toString(),
      }).catch(() => undefined);
      const today = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
      }).format(new Date());
      for (let i = 0; i < 4; i++) {
        await post(cookie, "/api/v1/tasks", {
          title: `On the board ${i}`,
          projectId: project.id,
          assigneeIds: [ana.id.toString()],
          dueAt: today,
        });
      }
      for (let i = 0; i < 20; i++) {
        const asked = await post(cookie, "/api/v1/tasks", {
          title: `Waiting on Bia ${i}`,
          projectId: project.id,
          assigneeIds: [ana.id.toString()],
        });
        await post(cookie, `/api/v1/tasks/${asked.id}/review`, {
          approverId: bia.id.toString(),
        });
        const theirs = await post(biaCookie, "/api/v1/tasks", {
          title: `Waiting on Ana ${i}`,
          projectId: project.id,
          assigneeIds: [bia.id.toString()],
        });
        await post(biaCookie, `/api/v1/tasks/${theirs.id}/review`, {
          approverId: ana.id.toString(),
        });
      }
      const context = await browser.newContext({
        viewport: { width: 1440, height: 860 },
      });
      await context.addCookies([
        {
          name: "projects_auth_token",
          value: cookie.slice(cookie.indexOf("=") + 1),
          url: origin,
        },
      ]);
      const page = await context.newPage();
      const found: string[] = [];
      try {
        for (const [layout, selector] of [
          ["kanban", "[data-board-columns]"],
          ["gantt", "[data-gantt-scale]"],
        ] as const) {
          await page.goto(`${origin}/minhas/hoje?layout=${layout}`);
          await page.waitForLoadState("networkidle");
          await page
            .locator('[data-review-queue="others"]')
            .getByRole("button", { expanded: false })
            .click();
          await page
            .locator('[data-review-queue="others"] li')
            .first()
            .waitFor();
          await page.locator('[data-review-queue="me"] li').first().waitFor();
          const sizes = await page.evaluate((what) => {
            const board = document.querySelector<HTMLElement>(what);
            const rem = Number.parseFloat(
              getComputedStyle(document.documentElement).getPropertyValue(
                "--spacing",
              ),
            );
            return {
              board: board?.getBoundingClientRect().height ?? 0,
              floor:
                (Number.isFinite(rem) ? rem : 0.25) *
                80 *
                Number.parseFloat(
                  getComputedStyle(document.documentElement).fontSize,
                ),
            };
          }, selector);
          // NOTE: the chart's own toolbar sits inside the 20rem, so its scroller gets a bit less.
          const need = layout === "kanban" ? sizes.floor - 16 : sizes.floor / 2;
          if (sizes.board < need) {
            found.push(
              `${layout}: the board is ${Math.round(sizes.board)}px tall between the two lists, under ${Math.round(need)}px`,
            );
          }
        }
        // NOTE: Codex r2 on fazer-ai/projects#398. And with a long column and no review at all, the
        // board stays the page's height and its columns scroll on their own, mounting only the cards
        // in view, as without the section above.
        const cleo = await createHuman({
          email: "cleo.tall@example.com",
          handle: "cleo-tall",
          name: "Cleo",
        });
        const cleoCookie = await sessionCookieFor(cleo);
        for (let i = 0; i < 40; i++) {
          await post(cleoCookie, "/api/v1/tasks", {
            title: `A long Today ${i}`,
            projectId: project.id,
            assigneeIds: [cleo.id.toString()],
            dueAt: today,
          });
        }
        await context.clearCookies();
        await context.addCookies([
          {
            name: "projects_auth_token",
            value: cleoCookie.slice(cleoCookie.indexOf("=") + 1),
            url: origin,
          },
        ]);
        for (const [layout, selector] of [
          ["kanban", "[data-board-columns]"],
          ["gantt", "[data-gantt-scale]"],
        ] as const) {
          await page.goto(`${origin}/minhas/hoje?layout=${layout}`);
          await page.waitForLoadState("networkidle");
          await page.getByText("A long Today 0").first().waitFor();
          const reading = await page.evaluate((what) => {
            const board = document.querySelector<HTMLElement>(what);
            return {
              bottom: board?.getBoundingClientRect().bottom ?? 0,
              mounted: board?.querySelectorAll("li").length ?? 0,
            };
          }, selector);
          if (reading.bottom > 860 + 0.5) {
            found.push(
              `${layout} with a long column: the board ends at ${Math.round(reading.bottom)}px, past the 860px screen`,
            );
          }
          if (layout === "kanban" && reading.mounted >= 40) {
            found.push(
              `kanban with a long column: ${reading.mounted} cards mounted, every one of them`,
            );
          }
        }
      } finally {
        await context.close();
      }
      expect(found).toEqual([]);
    },
    180_000,
  );

  test.skipIf(!browserInstalled)(
    "leaving the toasts by Tab or Shift+Tab after the dialog's element was disabled lands in the dialog",
    async () => {
      const scene = await toastScene();
      const { page } = scene;
      const found: string[] = [];
      const where = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          const dialogs = Array.from(
            document.querySelectorAll('[role="dialog"]'),
          );
          return {
            inDialog: dialogs.some((d) => d.contains(el)),
            inList: !!el?.closest("ol"),
            tag: el?.tagName ?? "",
            label: el?.getAttribute("aria-label") ?? "",
          };
        });
      // NOTE: the element of the dialog holding the focus now, disabled once F8 left it.
      const focusTarget = () =>
        page.evaluate(() => {
          for (const el of document.querySelectorAll("[data-r12]")) {
            (el as HTMLInputElement | HTMLButtonElement).disabled = false;
            el.removeAttribute("data-r12");
          }
          const el = document.activeElement;
          if (
            !(
              el instanceof HTMLInputElement || el instanceof HTMLButtonElement
            ) ||
            !el.closest('[role="dialog"]')
          )
            return el?.tagName ?? "nothing";
          el.setAttribute("data-r12", "");
          return "";
        });
      const disableTarget = () =>
        page.evaluate(() => {
          const el = document.querySelector("[data-r12]");
          if (el) (el as HTMLInputElement | HTMLButtonElement).disabled = true;
        });
      try {
        await scene.list();
        await scene.completeOnList();
        await scene.openPanel();
        await scene.settled();

        for (const direction of ["Shift+Tab", "Tab"] as const) {
          const missing = await focusTarget();
          if (missing) {
            found.push(`${direction}: the dialog's focus is on ${missing}`);
            continue;
          }
          await page.keyboard.press("F8");
          await disableTarget();
          let at = await where();
          let presses = 0;
          while (at.inList && presses < 8) {
            await page.keyboard.press(direction);
            presses++;
            at = await where();
          }
          if (!at.inDialog) {
            found.push(
              `${direction} out of the list focused ${JSON.stringify(at)}`,
            );
          }
          // NOTE: the next press from where it landed stays in the dialog too.
          await page.keyboard.press(direction);
          at = await where();
          if (!at.inDialog) {
            found.push(`${direction} once more focused ${JSON.stringify(at)}`);
          }
          // NOTE: back on a field of the panel for the next direction.
          await page.evaluate(() => {
            const field = document.querySelector<HTMLInputElement>(
              '[role="dialog"] input:not([disabled])',
            );
            field?.focus();
          });
        }
      } finally {
        await scene.context.close();
      }
      expect(found).toEqual([]);
    },
    120_000,
  );

  // NOTE: fazer-ai/projects#737. Only the six-dot handle started a drag, so a card picked up the way
  // a Kanban card is (anywhere on it) did nothing, and My tasks opened its Kanban by date, where no
  // card had a handle at all. These drag real cards in Chromium, by mouse and by finger, and read the
  // result back from the API.
  async function dragBoard(
    tasks: string[],
    { dueInDays }: { dueInDays?: number } = {},
  ) {
    const ana = await createHuman({
      email: "ana@example.com",
      handle: "ana",
      name: "Ana",
      role: "ADMIN",
    });
    if (!origin) origin = await bootServer();
    const cookie = await sessionCookieFor(ana);
    const project = await post(cookie, "/api/v1/projects", { title: "Drag" });
    const ids: Record<string, string> = {};
    for (const title of tasks) {
      ids[title] = (
        await post(cookie, "/api/v1/tasks", {
          title,
          projectId: project.id,
          assigneeIds: [ana.id.toString()],
          ...(dueInDays !== undefined && {
            dueAt: new Date(Date.now() + dueInDays * 86_400_000)
              .toISOString()
              .slice(0, 10),
            allDay: true,
          }),
        })
      ).id;
    }
    const { data: statuses } = (await call(cookie, "/api/v1/statuses")) as {
      data: {
        id: string;
        name: string;
        category: string;
        isDefault: boolean;
      }[];
    };
    const first = statuses.find((status) => status.isDefault);
    const other = statuses.find(
      (status) => status.category === "TODO" && !status.isDefault,
    );
    if (!first || !other) throw new Error("the seed needs two TODO statuses");
    const statusOf = async (title: string) =>
      (
        (await call(cookie, `/api/v1/tasks/${ids[title]}`)) as {
          statusId: string;
        }
      ).statusId;
    const orderIn = async () => {
      const { data } = (await call(cookie, "/api/v1/tasks/search", {
        filter: { field: "project", op: "eq", value: project.id },
        sort: [{ field: "sortOrder", dir: "asc" }],
      })) as { data: { title: string }[] };
      return data.map((task) => task.title);
    };
    return {
      cookieValue: cookie.slice(cookie.indexOf("=") + 1),
      project,
      first,
      other,
      statusOf,
      orderIn,
    };
  }

  async function boardContext(
    cookieValue: string,
    options: Parameters<Browser["newContext"]>[0],
  ) {
    const context = await browser.newContext(options);
    await context.addCookies([
      { name: "projects_auth_token", value: cookieValue, url: origin },
    ]);
    return context;
  }

  test.skipIf(!browserInstalled)(
    "a Kanban card is dragged by its body with the mouse, and a plain click still opens it",
    async () => {
      const board = await dragBoard(["Card A", "Card B"]);
      const context = await boardContext(board.cookieValue, {
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      const settled = trackRequests(page);
      try {
        await page.goto(`${origin}/p/${board.project.id}?layout=kanban`);
        const title = page.getByRole("link", { name: "Card A" });
        await title.waitFor();
        // NOTE: fazer-ai/projects#1343. The empty column is aimed at as a whole: its list draws no box
        // until a card is held.
        const target = page.locator(
          `section[aria-label="${board.other.name}"]`,
        );
        const to = await centerOf(target);
        const written = page.waitForResponse(
          (response) =>
            response.request().method() === "PATCH" &&
            response.url().includes("/api/v1/tasks/"),
          { timeout: 10_000 },
        );
        await mouseDrag(page, await centerOf(title), to);
        await written;
        expect(await board.statusOf("Card A")).toBe(board.other.id);
        expect(new URL(page.url()).pathname).toBe(`/org/p/${board.project.id}`);
        // NOTE: a card picked up and put back where it was is released over its own title link,
        // the one it was pressed on, so the browser sends that link a click; it must not open it.
        const cardB = page.getByRole("link", { name: "Card B" });
        const home = await centerOf(cardB);
        await page.mouse.move(home.x, home.y);
        await page.mouse.down();
        for (const step of [10, 20, 30, 40, 30, 20, 10, 0]) {
          await page.mouse.move(home.x + step, home.y);
          await page.waitForTimeout(16);
        }
        await page.waitForTimeout(250);
        await page.mouse.up();
        await page.waitForTimeout(300);
        expect(new URL(page.url()).pathname).toBe(`/org/p/${board.project.id}`);
        await cardB.click();
        await page.waitForURL(/\/t\/\d+/);
      } finally {
        await settled();
        await context.close();
      }
    },
    120_000,
  );

  test.skipIf(!browserInstalled)(
    "on a phone a card held still and moved reorders its column, and a swipe only scrolls",
    async () => {
      const board = await dragBoard(["Card A", "Card B", "Card C"]);
      const context = await boardContext(board.cookieValue, {
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      const settled = trackRequests(page);
      try {
        await page.goto(`${origin}/p/${board.project.id}?layout=kanban`);
        const cardA = page.getByRole("link", { name: "Card A" });
        const cardC = page.getByRole("link", { name: "Card C" });
        await cardC.waitFor();
        // NOTE: the tasks open in the default status, the board's second column, past a phone's
        // width; scrolled into view as a finger would.
        await cardA.scrollIntoViewIfNeeded();
        const writes: string[] = [];
        page.on("request", (request) => {
          if (
            request.method() !== "GET" &&
            /\/api\/v1\/tasks\/(reorder|\d+)$/.test(
              new URL(request.url()).pathname,
            )
          ) {
            writes.push(request.url());
          }
        });
        const above = await centerOf(cardA);
        await touchDrag(
          context,
          page,
          await centerOf(cardC),
          {
            x: above.x,
            y: above.y - 12,
          },
          0,
        );
        await page.waitForTimeout(500);
        expect(writes).toEqual([]);
        // NOTE: a card held long enough to be picked up and let go where it was is put back, not
        // opened: the browser takes the hold for a tap and sends the title link a click (Codex r2).
        await touchDrag(
          context,
          page,
          await centerOf(cardA),
          await centerOf(cardA),
          400,
          1,
        );
        await page.waitForTimeout(500);
        expect(new URL(page.url()).pathname).toBe(`/org/p/${board.project.id}`);
        expect(writes).toEqual([]);
        const written = page.waitForResponse(
          (response) => response.url().includes("/api/v1/tasks/reorder"),
          { timeout: 10_000 },
        );
        const from = await centerOf(cardC);
        const to = await centerOf(cardA);
        await touchDrag(context, page, from, { x: to.x, y: to.y - 12 }, 400);
        await written;
        expect((await board.orderIn())[0]).toBe("Card C");
      } finally {
        await settled();
        await context.close();
      }
    },
    120_000,
  );

  // NOTE: Codex r2 on #1351. By day a card moves only within its own column. An empty column with no box
  // to measure sent the drop to the nearest card, in the day the drag came from, and saved that order.
  test.skipIf(!browserInstalled)(
    "a card let go over an empty day of the Kanban by day keeps its order",
    async () => {
      const board = await dragBoard(["Card A", "Card B"], { dueInDays: 1 });
      const context = await boardContext(board.cookieValue, {
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      const settled = trackRequests(page);
      try {
        await page.goto(
          `${origin}/minhas/proximos?layout=kanban&group=day&sort=manual`,
        );
        const cardA = page.getByRole("link", { name: "Card A" });
        await page.getByRole("link", { name: "Card B" }).waitFor();
        const writes: string[] = [];
        page.on("request", (request) => {
          if (request.method() !== "GET") writes.push(request.url());
        });
        const before = await board.orderIn();
        const columns = page.locator("section[data-column-index]");
        // NOTE: read off the page: which day the task falls on depends on the zone of its reader.
        const own = Number(
          await columns
            .filter({ has: cardA })
            .getAttribute("data-column-index"),
        );
        const next = await centerOf(columns.nth(own + 1));
        const lowest = await centerOf(
          page.getByRole("link", { name: "Card B" }),
        );
        await mouseDrag(page, await centerOf(cardA), {
          x: next.x,
          y: lowest.y,
        });
        await page.waitForTimeout(500);
        expect(writes.filter((url) => url.includes("/tasks"))).toEqual([]);
        expect(await board.orderIn()).toEqual(before);
      } finally {
        await settled();
        await context.close();
      }
    },
    120_000,
  );

  test.skipIf(!browserInstalled)(
    "My tasks opens its Kanban by status, where a drag moves the task, and a Kanban by date says why nothing drags",
    async () => {
      const board = await dragBoard(["Mine A"]);
      const context = await boardContext(board.cookieValue, {
        viewport: { width: 1440, height: 900 },
      });
      const page = await context.newPage();
      const settled = trackRequests(page);
      try {
        await page.goto(`${origin}/minhas?layout=kanban`);
        const title = page.getByRole("link", { name: "Mine A" });
        await title.waitFor();
        // NOTE: fazer-ai/projects#1343. The empty column is aimed at as a whole: its list draws no box
        // until a card is held.
        const target = page.locator(
          `section[aria-label="${board.other.name}"]`,
        );
        const written = page.waitForResponse(
          (response) =>
            response.request().method() === "PATCH" &&
            response.url().includes("/api/v1/tasks/"),
          { timeout: 10_000 },
        );
        await mouseDrag(page, await centerOf(title), await centerOf(target));
        await written;
        expect(await board.statusOf("Mine A")).toBe(board.other.id);
        await page.goto(`${origin}/minhas?layout=kanban&group=due`);
        await page.getByRole("link", { name: "Mine A" }).waitFor();
        await page.locator("[data-drag-off]").waitFor();
      } finally {
        await settled();
        await context.close();
      }
    },
    120_000,
  );

  for (const interaction of INTERACTIONS) {
    test.skipIf(!browserInstalled)(
      `what opens on a click: ${interaction.name}`,
      async () => {
        const { cookieValue } = await seeded();
        expect(await sweep(origin, cookieValue, [], [interaction])).toEqual([]);
      },
      180_000,
    );
  }
});
