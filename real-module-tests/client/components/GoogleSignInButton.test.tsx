/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
import { GoogleSignInButton } from "@/client/components/GoogleSignInButton";
import { ThemeProvider } from "@/client/contexts/ThemeContext";
import { i18nWrapper } from "@/tests/utils/i18n";

// NOTE: fazer-ai/projects#1014, from the template (fullstack#727). Google's button iframe (the personalized button of a person signed in to Google)
// holds a light document. Under the dark theme's `color-scheme: dark` the browser paints that
// iframe's backdrop opaque white, so whatever holds the iframe declares light, Google's own.
const widths: number[] = [];
let failDraw = false;
let prompts = 0;
function stubGsi() {
  widths.length = 0;
  failDraw = false;
  prompts = 0;
  const id = {
    initialize: () => {},
    prompt: () => {
      prompts += 1;
    },
    cancel: () => {},
    disableAutoSelect: () => {},
    renderButton: (parent: HTMLElement, options: { width: number }) => {
      if (failDraw) throw new Error("gsi failed");
      widths.push(options.width);
      for (let i = 0; i < 2; i++) {
        const button = document.createElement("div");
        button.setAttribute("role", "button");
        button.tabIndex = 0;
        parent.appendChild(button);
      }
      // NOTE: a stand-in for Google's iframe: happy-dom refuses to load an iframe page.
      const iframe = document.createElement("div");
      iframe.dataset.gsiFrame = "";
      parent.appendChild(iframe);
    },
  };
  (window as unknown as { google: unknown }).google = { accounts: { id } };
}

describe("GoogleSignInButton", () => {
  afterEach(() => {
    cleanup();
    delete (window as unknown as { google?: unknown }).google;
    localStorage.removeItem("@app:theme");
  });

  for (const theme of ["dark", "light"]) {
    test(`Google's iframe sits under a light color scheme in the ${theme} theme`, async () => {
      localStorage.setItem("@app:theme", theme);
      stubGsi();
      const { container } = render(
        <ThemeProvider>
          <GoogleSignInButton clientId="client" onCredential={() => {}} />
        </ThemeProvider>,
        { wrapper: i18nWrapper() },
      );
      const iframe = await waitFor(() => {
        const found = container.querySelector("[data-gsi-frame]");
        if (!found) throw new Error("no iframe yet");
        return found;
      });
      expect(iframe.closest(".scheme-light")).not.toBeNull();
    });
  }

  // NOTE: fazer-ai/projects#1063, from the template (fullstack#732). In Chrome One Tap is FedCM's bubble, drawn by the browser with its own theme (white over
  // the dark theme), which the page cannot style, so the button never asks for it.
  test("draws the button without prompting One Tap", async () => {
    stubGsi();
    const { container } = render(
      <ThemeProvider>
        <GoogleSignInButton clientId="client" onCredential={() => {}} />
      </ThemeProvider>,
      { wrapper: i18nWrapper() },
    );
    await waitFor(() => {
      if (!container.querySelector("[data-gsi-frame]"))
        throw new Error("no button yet");
    });
    expect(prompts).toBe(0);
  });

  // NOTE: a ResizeObserver that fires on demand for what it observes, and every element as wide as
  // `setWidth` says, so a resize is a call in the test.
  async function renderResizable(onError?: (err: unknown) => void) {
    const observed: { target: Element; fire: () => void }[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private callback: () => void) {}
      observe(target: Element) {
        observed.push({ target, fire: this.callback });
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    let width = 300;
    const offsetWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetWidth",
    );
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get: () => width,
    });
    restore = () => {
      globalThis.ResizeObserver = original;
      if (offsetWidth)
        Object.defineProperty(
          HTMLElement.prototype,
          "offsetWidth",
          offsetWidth,
        );
    };
    stubGsi();
    const { container } = render(
      <ThemeProvider>
        <GoogleSignInButton
          clientId="client"
          onCredential={() => {}}
          onError={onError}
          resizeSettleMs={0}
        />
      </ThemeProvider>,
      { wrapper: i18nWrapper() },
    );
    const iframe = await waitFor(() => {
      const found = container.querySelector("[data-gsi-frame]");
      if (!found) throw new Error("no iframe yet");
      return found;
    });
    const wrapper = iframe.parentElement?.parentElement as HTMLElement;
    const resizeTo = (next: number) => {
      width = next;
      for (const o of observed) if (o.target === wrapper) o.fire();
    };
    return { container, wrapper, resizeTo };
  }
  let restore = () => {};
  afterEach(() => {
    restore();
    restore = () => {};
  });

  // NOTE: fazer-ai/projects#1014, from the template (fullstack#727). GSI draws the button at the width it is given: a card that narrows after the
  // render gets the button drawn again at its width, and the width it was drawn at draws nothing new.
  test("the button is drawn again when its wrapper settles at another width", async () => {
    const { wrapper, resizeTo } = await renderResizable();
    expect(widths).toEqual([300]);
    resizeTo(300);
    await waitFor(() => expect(wrapper.dataset.width).toBe("300"));
    expect(widths).toEqual([300]);
    resizeTo(222);
    await waitFor(() => expect(widths).toEqual([300, 222]));
  });

  // NOTE: From the template (collab#1217), review r2. A keyboard user on the button keeps it: the redraw waits until the
  // focus leaves the button, not while it moves inside it.
  test("the redraw waits while the focus is on the button", async () => {
    const { container, wrapper, resizeTo } = await renderResizable();
    const [button, other] =
      container.querySelectorAll<HTMLElement>('[role="button"]');
    button?.focus();
    expect(document.activeElement).toBe(button as HTMLElement);
    resizeTo(222);
    await waitFor(() => expect(wrapper.dataset.width).toBe("222"));
    other?.focus();
    expect(widths).toEqual([300]);
    other?.blur();
    await waitFor(() => expect(widths).toEqual([300, 222]));
  });

  // NOTE: From the template (collab#1217), review r3. Focus leaving Google's iframe for the page reaches no `focusout` of
  // the container: the page's `focusin` outside it lets the redraw run.
  test("the redraw runs when the focus lands outside after leaving Google's iframe", async () => {
    const { container, wrapper, resizeTo } = await renderResizable();
    const iframe = container.querySelector("[data-gsi-frame]") as HTMLElement;
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    let active: Element = iframe;
    Object.defineProperty(document, "activeElement", {
      configurable: true,
      get: () => active,
    });
    try {
      resizeTo(222);
      await waitFor(() => expect(wrapper.dataset.width).toBe("222"));
      expect(widths).toEqual([300]);
      active = outside;
      outside.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      await waitFor(() => expect(widths).toEqual([300, 222]));
    } finally {
      // NOTE: drops the own property, so the document's real getter answers again.
      delete (document as unknown as { activeElement?: unknown }).activeElement;
      outside.remove();
    }
  });

  // NOTE: From the template (collab#1217), reviews r2 and r3. An error from the SDK in a redraw reaches `onError`, as one at
  // the first render does, and the button that worked stays; a later report of the same width draws
  // it again.
  test("a redraw the SDK refuses keeps the button that worked and reaches onError", async () => {
    const errors: unknown[] = [];
    const { container, resizeTo } = await renderResizable((err) =>
      errors.push(err),
    );
    const before = [
      ...container.querySelectorAll("[data-gsi-frame], [role=button]"),
    ];
    failDraw = true;
    resizeTo(222);
    await waitFor(() => expect(errors).toHaveLength(1));
    expect([
      ...container.querySelectorAll("[data-gsi-frame], [role=button]"),
    ]).toEqual(before);
    failDraw = false;
    resizeTo(222);
    await waitFor(() => expect(widths).toEqual([300, 222]));
  });
});
