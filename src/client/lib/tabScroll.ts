import { type FocusEvent, useRef } from "react";

// NOTE: fazer-ai/projects#1252 (fullstack-master#867). Where a dialog itself scrolls (below 30rem of
// height), Radix moves the focus with `preventScroll` when Tab wraps around (Shift+Tab from the first
// control to the last, Tab from the last back to the first), and when it opens, so the focused
// control would sit out of sight. These handlers, spread on the box that scrolls (the modal's
// `data-modal-scroll`, the discard confirmation's own content, a popover that scrolls), bring a
// control the keyboard focuses from inside the box into view; `nearest` leaves a control already in
// view where it is. Only for a move inside the dialog: the focus Radix puts on a control when the dialog opens
// comes from outside, and scrolling to it could push the start of a long title out of view. And only
// after a Tab: a press in a text field places the caret, and scrolling under the pointer would move
// what it drags. `:focus-visible` does not tell them apart, since a clicked text field matches it.
export function useScrollToTabbedControl() {
  const tabbed = useRef(false);
  return {
    onKeyDownCapture: (e: { key: string }) => {
      if (e.key === "Tab") tabbed.current = true;
    },
    onPointerDownCapture: () => {
      tabbed.current = false;
    },
    onFocus: (e: FocusEvent<HTMLElement>) => {
      const dialog = e.currentTarget;
      if (e.target === dialog) return;
      const from = e.relatedTarget;
      if (!(from instanceof Node) || !dialog.contains(from)) return;
      if (!tabbed.current) return;
      if (dialog.scrollHeight <= dialog.clientHeight + 1) return;
      e.target.scrollIntoView({ block: "nearest", inline: "nearest" });
    },
  };
}
