import { useCallback, useRef, useState } from "react";
import { useLocation } from "react-router";
import { appUrl } from "@/client/lib/pageOrganization";
import { type DeepLinkTarget, parseFragment } from "@/shared/deepLinks";

// fazer-ai/projects#340. Bringing the place an address points at (a comment, the description, the
// review block) into view: scrolled to once, focused, and tinted for a moment. The fragments
// themselves are `src/shared/deepLinks.ts`.

export const DEEP_LINK_ATTR = "data-deeplink-target";
// NOTE: the sections of the task panel an address can point at, marked by `TaskReview` and the
// description field.
export const DEEP_LINK_SECTIONS = {
  review: "[data-review-section]",
  description: "[data-description]",
} as const;
// NOTE: how long the tint stays, its fade included (`public/index.css` fades it over the last
// `DEEP_LINK_FADE_MS`).
export const DEEP_LINK_HIGHLIGHT_MS = 2000;
export const DEEP_LINK_FADE_MS = 600;

export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

const FOCUSABLE =
  "a[href], button, input, select, textarea, [tabindex], [contenteditable='true']";

// NOTE: the scroll is the browser's own, so it walks every scrolling ancestor (the task panel, the
// project's comments sheet, the page). With reduced motion it jumps. The focus does not scroll a
// second time, and an element the keyboard cannot reach is made focusable from script only.
export function revealElement(element: HTMLElement): void {
  element.scrollIntoView({
    block: "center",
    behavior: prefersReducedMotion() ? "auto" : "smooth",
  });
  if (!element.matches(FOCUSABLE)) element.setAttribute("tabindex", "-1");
  element.focus({ preventScroll: true });
  element.setAttribute(DEEP_LINK_ATTR, "on");
  setTimeout(
    () => element.setAttribute(DEEP_LINK_ATTR, "fading"),
    DEEP_LINK_HIGHLIGHT_MS - DEEP_LINK_FADE_MS,
  );
  setTimeout(
    () => element.removeAttribute(DEEP_LINK_ATTR),
    DEEP_LINK_HIGHLIGHT_MS,
  );
}

// NOTE: the absolute address of a comment, what "Copy link" puts on the clipboard: the host is the
// reader's, as the server's links are the deployment's.
// NOTE: fazer-ai/projects#649. A path inside the app gets the page's organization in front, so the link
// opens in it.
export function absoluteUrl(path: string): string {
  return appUrl(path);
}

export interface DeepLinkRequest {
  // NOTE: the history entry that asked, so each navigation is answered once: a live reread, a tab
  // switched and back or a re-render never scroll again, and a new click, Back or Forward (a new
  // entry, or another one) does.
  key: string;
  pathname: string;
  // NOTE: null is a fragment that names nothing (`#xyz`, `#c-abc`): the caller says so and resolves.
  target: DeepLinkTarget | null;
}

// NOTE: what the current address asks to bring into view, until the caller resolves it. Read from
// the address on every render, not copied into state, so a navigation is seen in the render it lands.
export function useDeepLink(): {
  request: DeepLinkRequest | null;
  resolve: (key: string) => void;
} {
  const location = useLocation();
  // NOTE: an entry is its router key AND its fragment. A bare `#c-10` link in a comment is a native
  // navigation, whose entry carries no router key of its own (`default`, as the one it left), so the
  // key alone answered the new place as already resolved (Codex r4 on #356).
  const entry = `${location.key}${location.hash}`;
  const [resolved, setResolved] = useState<string | null>(null);
  // NOTE: a resolution holds for the entry it was made on while the reader stays there. Leaving it,
  // even for an entry with no fragment, forgets it, so Back to that entry brings its place into view
  // again (Codex r2 on #356; docs/notifications.md).
  const [onEntry, setOnEntry] = useState(entry);
  if (onEntry !== entry) {
    setOnEntry(entry);
    if (resolved !== null) setResolved(null);
  }
  const currentEntry = useRef(entry);
  currentEntry.current = entry;
  const target = parseFragment(location.hash);
  const request =
    target === undefined || resolved === entry
      ? null
      : { key: entry, pathname: location.pathname, target };
  // NOTE: an answer for an entry the reader already left (an older page of comments failing late)
  // is dropped, or it would unresolve the entry they are on and bring its place into view again
  // (Codex r1 on #356).
  const resolve = useCallback((key: string) => {
    if (key === currentEntry.current) setResolved(key);
  }, []);
  return { request, resolve };
}
