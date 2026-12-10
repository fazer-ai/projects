import { createContext, type ReactNode, useContext, useState } from "react";

const PortalContainerContext = createContext<HTMLElement | null>(null);

// NOTE: fazer-ai/projects#237. A modal Radix dialog locks scrolling with react-remove-scroll, which
// cancels every wheel and touch move whose target is outside the dialog's own content. A popover,
// menu or tooltip portaled to <body> from inside the dialog is outside it, so a list in it never
// scrolled (measured in the task panel: scrollTop stayed at 0 after a 300px wheel). Every modal
// wraps its content in this provider, and every floating portal takes `usePortalContainer()` as its
// `container`, so whatever opens inside a modal lands inside it and scrolls like the rest of it.
// A dialog's own portal does NOT take it: dialogs stack by open order at the end of <body>
// (docs/modals.md). `portal-container-fence.test.ts` holds both rules.
//
// The anchor is `display: contents` and the layers in it are `position: fixed`, so it adds no box
// to the dialog's layout. It goes FIRST, so the dialog's own last child stays its own (the mobile
// drawer ends with its scrolling nav, fazer-ai/projects#238); the layers still paint on top, by
// their z-index.
export function PortalContainerProvider({ children }: { children: ReactNode }) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  return (
    <PortalContainerContext.Provider value={node}>
      <div ref={setNode} data-portal-container="" className="contents" />
      {children}
    </PortalContainerContext.Provider>
  );
}

// NOTE: null outside any modal, which every Radix portal reads as <body>.
export function usePortalContainer(): HTMLElement | null {
  return useContext(PortalContainerContext);
}
