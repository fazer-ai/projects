import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { useAutoGrow } from "@/client/hooks/useAutoGrow";

// NOTE: fazer-ai/projects#456. Without `field-sizing: content` (Firefox, older Safari) the field is
// sized from its `scrollHeight` on every value and again when its width changes, never on a height
// change. happy-dom has no layout, so the sizes are given to the element by hand.

const OriginalObserver = globalThis.ResizeObserver;
afterEach(() => {
  cleanup();
  globalThis.ResizeObserver = OriginalObserver;
});

function Field({ value, css }: { value: string; css: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(ref, value, css);
  return <textarea ref={ref} value={value} readOnly />;
}

function sized(
  el: HTMLTextAreaElement,
  sizes: { scroll: number; width: number },
) {
  Object.defineProperty(el, "scrollHeight", {
    configurable: true,
    get: () => sizes.scroll,
  });
  Object.defineProperty(el, "clientWidth", {
    configurable: true,
    get: () => sizes.width,
  });
}

describe("useAutoGrow", () => {
  test("without field-sizing the height follows the text, and a width change sizes it again", () => {
    const observed: Array<() => void> = [];
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: () => void) {}
      observe() {
        observed.push(this.callback);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    const sizes = { scroll: 28, width: 600 };
    const view = render(<Field value="curto" css={false} />);
    const el = view.container.querySelector("textarea") as HTMLTextAreaElement;
    sized(el, sizes);
    sizes.scroll = 84;
    view.rerender(<Field value={"longo ".repeat(40)} css={false} />);
    expect(el.style.height).toBe("84px");
    // NOTE: the observer read the width at mount, before the sizes were given; its first report
    // settles it at 600.
    for (const callback of observed) callback();
    expect(el.style.height).toBe("84px");

    sizes.scroll = 140;
    for (const callback of observed) callback();
    expect(el.style.height).toBe("84px");

    sizes.width = 320;
    for (const callback of observed) callback();
    expect(el.style.height).toBe("140px");
  });

  // NOTE: Codex r1 on #457. A web font that lands after the first fit wraps the text again with no
  // change of width or value.
  test("without field-sizing the field is fitted again once the web fonts are in", async () => {
    let fontsReady = () => {};
    const ready = new Promise<void>((resolve) => {
      fontsReady = resolve;
    });
    const fonts = Object.assign(new EventTarget(), { ready });
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: fonts,
    });
    try {
      const sizes = { scroll: 28, width: 600 };
      const view = render(<Field value="curto" css={false} />);
      const el = view.container.querySelector(
        "textarea",
      ) as HTMLTextAreaElement;
      sized(el, sizes);
      sizes.scroll = 56;
      fontsReady();
      await ready;
      await Promise.resolve();
      expect(el.style.height).toBe("56px");
      sizes.scroll = 84;
      fonts.dispatchEvent(new Event("loadingdone"));
      expect(el.style.height).toBe("84px");
      view.unmount();
      sizes.scroll = 112;
      fonts.dispatchEvent(new Event("loadingdone"));
      expect(el.style.height).toBe("84px");
    } finally {
      delete (document as { fonts?: unknown }).fonts;
    }
  });

  test("with field-sizing the CSS sizes the field and the hook leaves its height alone", () => {
    const view = render(<Field value="curto" css />);
    const el = view.container.querySelector("textarea") as HTMLTextAreaElement;
    view.rerender(<Field value={"longo ".repeat(40)} css />);
    expect(el.style.height).toBe("");
  });
});
