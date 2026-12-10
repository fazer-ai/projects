import { type RefObject, useEffect, useLayoutEffect } from "react";

// NOTE: fazer-ai/projects#456. A textarea that is as tall as its text, so a long value wraps on
// screen instead of scrolling inside the field. CSS `field-sizing: content` does it where the browser
// has it (the field also carries `field-sizing-content`); elsewhere (Firefox, older Safari) the
// height is set from `scrollHeight` on every value, and again when the field's width changes (a
// resized panel, a rotated phone) and once the web fonts are in, never on a height change, which the
// fit itself causes.
export function supportsFieldSizing(): boolean {
  return (
    typeof CSS !== "undefined" &&
    typeof CSS.supports === "function" &&
    CSS.supports("field-sizing", "content")
  );
}

function fit(el: HTMLTextAreaElement) {
  el.style.height = "auto";
  const borders = el.offsetHeight - el.clientHeight;
  el.style.height = `${el.scrollHeight + borders}px`;
}

export function useAutoGrow(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
  // NOTE: what the browser answers, unless a test says (happy-dom's `CSS.supports` cannot be
  // replaced).
  cssSizes: boolean = supportsFieldSizing(),
): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: the fit reads the element, and must run again for every value
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || cssSizes) return;
    fit(el);
  }, [ref, value, cssSizes]);

  useEffect(() => {
    const el = ref.current;
    if (!el || cssSizes || typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit(el);
    });
    observer.observe(el);
    // NOTE: a web font that lands after the first fit (`font-display: swap`) can wrap the title onto
    // more lines with no change of width or value, which `overflow-hidden` would then hide (Codex r1
    // on #457), so the field is fitted again once the fonts are in.
    const fonts = typeof document === "undefined" ? undefined : document.fonts;
    let live = true;
    const refit = () => {
      if (live) fit(el);
    };
    fonts?.ready.then(refit, () => {});
    fonts?.addEventListener?.("loadingdone", refit);
    return () => {
      live = false;
      observer.disconnect();
      fonts?.removeEventListener?.("loadingdone", refit);
    };
  }, [ref, cssSizes]);
}
