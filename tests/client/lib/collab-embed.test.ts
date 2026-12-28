/// <reference lib="dom" />

import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  installCollabEmbed,
  isMacPlatform,
  tellFrameRoute,
} from "@/client/lib/collab-embed";
import { acquireBeforeUnload } from "@/client/lib/unsavedGuard";

const HOST = "https://collab.example";
// NOTE: ⌘ on the Mac, Ctrl elsewhere, the same rule the collab reads with.
const mac = isMacPlatform(window.navigator);
const MOD = mac ? { metaKey: true } : { ctrlKey: true };
const CTRL = { metaKey: false, ctrlKey: true };
const META = { metaKey: true, ctrlKey: false };

// NOTE: the platform is read when the frame side is installed, so each test names its own.
function onPlatform(platform: string) {
  const own = Object.getOwnPropertyDescriptor(window.navigator, "platform");
  Object.defineProperty(window.navigator, "platform", {
    configurable: true,
    value: platform,
  });
  cleanups.push(() => {
    if (own) Object.defineProperty(window.navigator, "platform", own);
    else delete (window.navigator as { platform?: string }).platform;
  });
}

function field(html: string): Element {
  const box = document.createElement("div");
  box.innerHTML = html;
  document.body.append(box);
  return box.firstElementChild as Element;
}
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  document.body.innerHTML = "";
});

// NOTE: the page around the frame, a stand-in with a postMessage that records what it is sent.
function fakeParent() {
  const sent: { data: Record<string, unknown>; origin: string }[] = [];
  const win = {
    postMessage: (data: Record<string, unknown>, origin: string) =>
      sent.push({ data, origin }),
  } as unknown as Window;
  return { win, sent };
}

function install() {
  const parent = fakeParent();
  cleanups.push(installCollabEmbed(window, parent.win));
  return parent;
}

const announce = (
  source: Window,
  keys = [
    { key: "u", shift: false },
    { key: "d", shift: false },
    { key: "v", shift: true },
  ],
  origin = HOST,
) =>
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "fazer-ai:host-shortcuts", version: 1, keys },
      origin,
      source,
    }),
  );

function press(
  key: string,
  mods: Partial<KeyboardEventInit> = {},
  target: EventTarget = document.body,
) {
  const e = new KeyboardEvent("keydown", {
    key,
    ...MOD,
    bubbles: true,
    cancelable: true,
    ...mods,
  });
  target.dispatchEvent(e);
  return e;
}

const keydowns = (sent: { data: Record<string, unknown>; origin: string }[]) =>
  sent.filter((m) => m.data.type === "fazer-ai:keydown");

describe("installCollabEmbed", () => {
  test("framed, it says it is ready to the page around it", () => {
    const { sent } = install();
    expect(sent).toEqual([
      { data: { type: "fazer-ai:frame-ready" }, origin: "*" },
    ]);
  });

  test("an announced ⌘ key goes to the page that announced it, once, with the browser's default stopped", () => {
    const { win, sent } = install();
    announce(win);
    const e = press("u");
    expect(e.defaultPrevented).toBe(true);
    expect(keydowns(sent)).toEqual([
      {
        data: {
          type: "fazer-ai:keydown",
          key: "u",
          metaKey: mac,
          ctrlKey: !mac,
          shiftKey: false,
          altKey: false,
          repeat: false,
        },
        origin: HOST,
      },
    ]);
    press("d");
    expect(keydowns(sent).length).toBe(2);
  });

  test("nothing goes before an announcement, nor for an announcement from another window", () => {
    const { sent } = install();
    press("u");
    announce(fakeParent().win);
    press("u");
    expect(keydowns(sent)).toEqual([]);
  });

  test("a key projects used, a key not announced, a single letter, both modifiers, Alt or the wrong Shift is not forwarded", () => {
    const { win, sent } = install();
    announce(win);
    const used = document.createElement("div");
    used.addEventListener("keydown", (e) => e.preventDefault());
    document.body.append(used);
    press("u", {}, used);
    press("k");
    press("u", { metaKey: false, ctrlKey: false });
    // NOTE: both modifiers together are no shortcut on any platform.
    press("u", { metaKey: true, ctrlKey: true });
    press("u", { altKey: true });
    press("u", { shiftKey: true });
    press("v");
    expect(keydowns(sent)).toEqual([]);
  });

  test("⇧⌘V in a text field stays with projects (paste without formatting), and goes elsewhere", () => {
    const { win, sent } = install();
    announce(win);
    const field = document.createElement("textarea");
    document.body.append(field);
    const inField = press("V", { shiftKey: true }, field);
    expect(inField.defaultPrevented).toBe(false);
    expect(keydowns(sent)).toEqual([]);
    press("V", { shiftKey: true });
    expect(keydowns(sent).length).toBe(1);
    press("u", {}, field);
    expect(keydowns(sent).length).toBe(2);
  });

  test("on the Mac, Ctrl outside a text field goes as it was pressed, like ⌘", () => {
    onPlatform("MacIntel");
    const { win, sent } = install();
    announce(win);
    const targets = [
      document.body,
      field('<input type="range">'),
      field('<input type="checkbox">'),
      field("<button>x</button>"),
      field("<select><option>u</option></select>"),
    ];
    for (const target of targets) {
      expect(press("u", CTRL, target).defaultPrevented).toBe(true);
    }
    press("V", { ...CTRL, shiftKey: true });
    press("u", META);
    expect(
      keydowns(sent).map(({ data }) => [data.key, data.metaKey, data.ctrlKey]),
    ).toEqual([
      ...targets.map(() => ["u", false, true]),
      ["V", false, true],
      ["u", true, false],
    ]);
  });

  test("on the Mac, Ctrl in a text field stays with the field, and ⌘ there still goes", () => {
    onPlatform("MacIntel");
    const { win, sent } = install();
    announce(win);
    for (const target of [
      field("<input>"),
      field("<textarea></textarea>"),
      field('<div contenteditable="true">x</div>'),
    ]) {
      expect(press("d", CTRL, target).defaultPrevented).toBe(false);
      expect(keydowns(sent)).toEqual([]);
      expect(press("d", META, target).defaultPrevented).toBe(true);
      expect(keydowns(sent.splice(0)).length).toBe(1);
    }
  });

  test("off the Mac, Ctrl goes from a text field too, and the Windows key never does", () => {
    onPlatform("Win32");
    const { win, sent } = install();
    announce(win);
    expect(press("d", CTRL, field("<input>")).defaultPrevented).toBe(true);
    expect(press("d", META).defaultPrevented).toBe(false);
    expect(keydowns(sent).length).toBe(1);
  });

  test("⌘B stays with the sidebar even when announced, though its window listener runs after this one", () => {
    const { win, sent } = install();
    let toggled = 0;
    const sidebar = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== "b") return;
      e.preventDefault();
      toggled++;
    };
    window.addEventListener("keydown", sidebar);
    cleanups.push(() => window.removeEventListener("keydown", sidebar));
    announce(win, [{ key: "b", shift: false }]);
    press("b");
    expect(toggled).toBe(1);
    expect(keydowns(sent)).toEqual([]);
  });

  test("a later announcement replaces the keys", () => {
    const { win, sent } = install();
    announce(win);
    announce(win, [{ key: "i", shift: false }]);
    press("u");
    press("i");
    expect(keydowns(sent).map((m) => m.data.key)).toEqual(["i"]);
  });

  test("outside a frame it does nothing, not even the ready message to itself", () => {
    const posted: unknown[] = [];
    const own = window.postMessage;
    window.postMessage = ((data: unknown) => {
      posted.push(data);
    }) as Window["postMessage"];
    try {
      cleanups.push(installCollabEmbed(window, window));
    } finally {
      window.postMessage = own;
    }
    expect(posted).toEqual([]);
    const e = press("u");
    expect(e.defaultPrevented).toBe(false);
  });
});

// NOTE: fazer-ai/projects#1212, the frame tells the page around it whether it holds unsaved work.
describe("the frame's unsaved work", () => {
  const dirtyOf = (sent: { data: Record<string, unknown>; origin: string }[]) =>
    sent.filter((m) => m.data.type === "fazer-ai:frame-dirty");

  test("nothing is told before the page announces itself, then the current state goes to its origin", () => {
    const { win, sent } = install();
    const release = acquireBeforeUnload();
    cleanups.push(release);
    expect(dirtyOf(sent)).toEqual([]);
    announce(win);
    expect(dirtyOf(sent)).toEqual([
      { data: { type: "fazer-ai:frame-dirty", dirty: true }, origin: HOST },
    ]);
  });

  test("a clean document says false when the page announces itself, so an old state never stays", () => {
    const { win, sent } = install();
    announce(win);
    expect(dirtyOf(sent)).toEqual([
      { data: { type: "fazer-ai:frame-dirty", dirty: false }, origin: HOST },
    ]);
  });

  test("each change after that is told once, and a second dirty form changes nothing", () => {
    const { win, sent } = install();
    announce(win);
    const first = acquireBeforeUnload();
    const second = acquireBeforeUnload();
    second();
    first();
    expect(dirtyOf(sent).map((m) => m.data.dirty)).toEqual([
      false,
      true,
      false,
    ]);
  });

  test("an announcement from another window, or nothing announced, sends nothing", () => {
    const { sent } = install();
    announce(fakeParent().win);
    const release = acquireBeforeUnload();
    release();
    expect(dirtyOf(sent)).toEqual([]);
  });

  test("after the frame's protocol is removed, a change is not told", () => {
    const parent = fakeParent();
    const remove = installCollabEmbed(window, parent.win);
    announce(parent.win);
    remove();
    const release = acquireBeforeUnload();
    release();
    expect(dirtyOf(parent.sent).map((m) => m.data.dirty)).toEqual([false]);
  });

  test("out of a frame it installs nothing and tells nothing", () => {
    const remove = installCollabEmbed(window, window);
    cleanups.push(remove);
    const own = window.postMessage;
    let posted = 0;
    window.postMessage = (() => {
      posted++;
    }) as Window["postMessage"];
    try {
      const release = acquireBeforeUnload();
      release();
    } finally {
      window.postMessage = own;
    }
    expect(posted).toBe(0);
  });
});

// NOTE: fazer-ai/projects#1368, the frame tells the page around it which screen is open, so the
// collab's "Open in a new tab" opens it (fazer-ai/collab#2672).
describe("the frame's route", () => {
  type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
  const setURL = (url: string) =>
    (window as unknown as HappyDomWindow).happyDOM.setURL(url);
  afterAll(() => setURL("about:blank"));
  const routesOf = (
    sent: { data: Record<string, unknown>; origin: string }[],
  ) => sent.filter((m) => m.data.type === "fazer-ai:frame-route");

  test("nothing is told before the page announces itself, then the path with slug, search and hash goes to its origin", () => {
    setURL("https://projects.example/acme/t/12?view=3#c-34");
    const { win, sent } = install();
    tellFrameRoute();
    expect(routesOf(sent)).toEqual([]);
    announce(win);
    expect(routesOf(sent)).toEqual([
      {
        data: { type: "fazer-ai:frame-route", path: "/acme/t/12?view=3#c-34" },
        origin: HOST,
      },
    ]);
  });

  test("each change of address after that is told, read when it is sent, and a change of fragment too", () => {
    setURL("https://projects.example/acme/");
    const { win, sent } = install();
    announce(win);
    window.history.pushState(null, "", "/acme/t/7");
    tellFrameRoute();
    window.history.pushState(null, "", "/login?next=%2Facme");
    tellFrameRoute();
    window.location.hash = "c-1";
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(routesOf(sent).map((m) => m.data.path)).toEqual([
      "/acme/",
      "/acme/t/7",
      "/login?next=%2Facme",
      "/login?next=%2Facme#c-1",
    ]);
    expect(routesOf(sent).every((m) => m.origin === HOST)).toBe(true);
  });

  test("a later announcement tells the path again, to the origin that announced", () => {
    setURL("https://projects.example/beta/");
    const { win, sent } = install();
    announce(win);
    announce(win, undefined, "https://other-collab.example");
    expect(routesOf(sent).map((m) => m.origin)).toEqual([
      HOST,
      "https://other-collab.example",
    ]);
  });

  test("an announcement from another window, or nothing announced, sends nothing", () => {
    setURL("https://projects.example/acme/");
    const { sent } = install();
    announce(fakeParent().win);
    tellFrameRoute();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(routesOf(sent)).toEqual([]);
  });

  test("after the frame's protocol is removed, a change is not told", () => {
    setURL("https://projects.example/acme/");
    const parent = fakeParent();
    const remove = installCollabEmbed(window, parent.win);
    announce(parent.win);
    remove();
    tellFrameRoute();
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    expect(routesOf(parent.sent)).toHaveLength(1);
  });

  test("out of a frame it tells nothing", () => {
    const remove = installCollabEmbed(window, window);
    cleanups.push(remove);
    const own = window.postMessage;
    let posted = 0;
    window.postMessage = (() => {
      posted++;
    }) as Window["postMessage"];
    try {
      tellFrameRoute();
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    } finally {
      window.postMessage = own;
    }
    expect(posted).toBe(0);
  });
});
