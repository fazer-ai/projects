/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { installCollabEmbed, isMacPlatform } from "@/client/lib/collab-embed";

const HOST = "https://collab.example";
// NOTE: ⌘ on the Mac, Ctrl elsewhere, the same rule the collab reads with.
const mac = isMacPlatform(window.navigator);
const MOD = mac ? { metaKey: true } : { ctrlKey: true };
const OTHER = mac ? { ctrlKey: true } : { metaKey: true };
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

  test("a key projects used, a key not announced, a single letter, the other modifier, Alt or the wrong Shift is not forwarded", () => {
    const { win, sent } = install();
    announce(win);
    const used = document.createElement("div");
    used.addEventListener("keydown", (e) => e.preventDefault());
    document.body.append(used);
    press("u", {}, used);
    press("k");
    press("u", { metaKey: false, ctrlKey: false });
    // NOTE: the other modifier is not the collab's ⌘ (Ctrl+D is forward delete in a Mac text field),
    // nor are both together.
    const other = press("d", { metaKey: false, ctrlKey: false, ...OTHER });
    expect(other.defaultPrevented).toBe(false);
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
