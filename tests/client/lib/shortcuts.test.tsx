/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { useShortcut } from "@/client/hooks/useShortcut";
import { registerShortcut } from "@/client/lib/shortcuts";

const removers: (() => void)[] = [];

function track(remove: () => void) {
  removers.push(remove);
  return remove;
}

afterEach(() => {
  while (removers.length) removers.pop()?.();
  cleanup();
});

// NOTE: happy-dom answers `getModifierState("AltGraph")` with `altKey`, which no browser does: a
// plain Alt reports AltGraph false, and AltGr (what some layouts need for `/`) reports it true
// together with Ctrl and Alt. `altGraph` models the latter explicitly.
function press(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit & { altGraph?: boolean } = {},
) {
  const { altGraph = false, ...rest } = init;
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...rest,
  });
  Object.defineProperty(event, "getModifierState", {
    value: (modifier: string) =>
      modifier === "AltGraph"
        ? altGraph
        : ((
            {
              Alt: rest.altKey,
              Control: rest.ctrlKey,
              Meta: rest.metaKey,
              Shift: rest.shiftKey,
            } as Record<string, boolean | undefined>
          )[modifier] ?? false),
  });
  target.dispatchEvent(event);
  return event;
}

describe("registerShortcut", () => {
  test("fires on its key and claims the event", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "n", handler: () => fired.push("n") }));
    const event = press(document.body, "n");
    expect(fired).toEqual(["n"]);
    expect(event.defaultPrevented).toBe(true);
  });

  test("letters ignore Caps Lock but not Shift", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "n", handler: () => fired.push("n") }));
    press(document.body, "N");
    press(document.body, "N", { shiftKey: true });
    expect(fired).toEqual(["n"]);
  });

  test("never fires while typing in a field", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "n", handler: () => fired.push("n") }));
    render(
      <div>
        <input aria-label="field" />
        <textarea aria-label="area" />
      </div>,
    );
    press(screen.getByLabelText("field"), "n");
    press(screen.getByLabelText("area"), "n");
    const rich = document.createElement("div");
    rich.contentEditable = "true";
    Object.defineProperty(rich, "isContentEditable", { value: true });
    document.body.append(rich);
    try {
      press(rich, "n");
    } finally {
      rich.remove();
    }
    expect(fired).toEqual([]);
  });

  test("never fires with Ctrl, Meta or Alt, nor on auto-repeat", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "c", handler: () => fired.push("c") }));
    press(document.body, "c", { ctrlKey: true });
    press(document.body, "c", { metaKey: true });
    press(document.body, "c", { altKey: true });
    press(document.body, "c", { repeat: true });
    expect(fired).toEqual([]);
  });

  test("leaves an event another handler already claimed", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "p", handler: () => fired.push("p") }));
    const claim = (event: Event) => event.preventDefault();
    document.body.addEventListener("keydown", claim);
    try {
      press(document.body, "p");
    } finally {
      document.body.removeEventListener("keydown", claim);
    }
    expect(fired).toEqual([]);
  });

  test("a page shortcut stays quiet inside a dialog or a menu", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "n", handler: () => fired.push("n") }));
    render(
      <div>
        <div role="dialog" aria-label="panel">
          <button type="button">in dialog</button>
        </div>
        <div role="menu">
          <button type="button">in menu</button>
        </div>
      </div>,
    );
    press(screen.getByText("in dialog"), "n");
    press(screen.getByText("in menu"), "n");
    expect(fired).toEqual([]);
  });

  // NOTE: fazer-ai/projects#686. What held the focus in the task panel can go away.
  test("with the focus on the page's body, a page shortcut answers unless a modal dialog is open", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "v", handler: () => fired.push("v") }));
    const { rerender } = render(<div role="dialog" data-state="open" />);
    press(document.body, "v");
    expect(fired).toEqual([]);
    rerender(<div role="dialog" data-state="closed" />);
    press(document.body, "v");
    expect(fired).toEqual(["v"]);
    // NOTE: the card that reports a problem, which leaves the page in use.
    rerender(<section role="dialog" aria-modal="false" />);
    press(document.body, "v");
    expect(fired).toEqual(["v", "v"]);
  });

  test("an arrow pressed on a control that moves with the arrows is left to it, unclaimed (Codex r1 on #299)", () => {
    const fired: string[] = [];
    track(
      registerShortcut({
        key: "ArrowRight",
        handler: () => fired.push("next"),
      }),
    );
    render(
      <div>
        <div role="radiogroup" aria-label="view">
          <input type="radio" aria-label="source" />
        </div>
        {/* biome-ignore lint/a11y/useMediaCaption: a test fixture. */}
        <video aria-label="clip" />
        <button type="button">plain</button>
      </div>,
    );
    const onRadio = press(screen.getByLabelText("source"), "ArrowRight");
    const onVideo = press(screen.getByLabelText("clip"), "ArrowRight");
    expect(fired).toEqual([]);
    expect(onRadio.defaultPrevented).toBe(false);
    expect(onVideo.defaultPrevented).toBe(false);
    press(screen.getByText("plain"), "ArrowRight");
    expect(fired).toEqual(["next"]);
  });

  test("the most recent registration wins, and the older one comes back", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "c", handler: () => fired.push("page") }));
    const removeNewer = track(
      registerShortcut({ key: "c", handler: () => fired.push("newer") }),
    );
    press(document.body, "c");
    removeNewer();
    press(document.body, "c");
    expect(fired).toEqual(["newer", "page"]);
  });

  test("`/` matches whatever it took to type it, AltGr included", () => {
    const fired: string[] = [];
    track(registerShortcut({ key: "/", handler: () => fired.push("/") }));
    press(document.body, "/", { shiftKey: true });
    press(document.body, "/", { ctrlKey: true, altKey: true, altGraph: true });
    expect(fired).toEqual(["/", "/"]);
  });
});

function ScopedPanel({ onKey }: { onKey: (who: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useShortcut("c", () => onKey("panel"), { scope: ref });
  return (
    <div role="dialog" aria-label="panel" tabIndex={-1}>
      <div ref={ref}>
        <button type="button">panel button</button>
      </div>
    </div>
  );
}

function Page({ onKey }: { onKey: (who: string) => void }) {
  useShortcut("c", () => onKey("page"));
  return <button type="button">page button</button>;
}

describe("useShortcut scopes", () => {
  test("inside the panel the panel answers; outside it, the page does", () => {
    const fired: string[] = [];
    const onKey = (who: string) => fired.push(who);
    render(
      <>
        <Page onKey={onKey} />
        <ScopedPanel onKey={onKey} />
      </>,
    );
    press(screen.getByText("panel button"), "c");
    press(screen.getByRole("dialog"), "c");
    press(screen.getByText("page button"), "c");
    expect(fired).toEqual(["panel", "panel", "page"]);
  });

  test("unmounting unregisters", () => {
    const fired: string[] = [];
    const { unmount } = render(<Page onKey={(who) => fired.push(who)} />);
    unmount();
    press(document.body, "c");
    expect(fired).toEqual([]);
  });

  test("`/` focuses a field without typing into it", () => {
    function Search() {
      const ref = useRef<HTMLInputElement>(null);
      useShortcut("/", () => ref.current?.focus());
      return <input ref={ref} aria-label="search" />;
    }
    render(<Search />);
    const event = press(document.body, "/");
    expect(document.activeElement).toBe(screen.getByLabelText("search"));
    expect(event.defaultPrevented).toBe(true);
  });
});
