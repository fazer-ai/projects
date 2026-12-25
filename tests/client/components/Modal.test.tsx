/// <reference lib="dom" />

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import {
  Modal,
  type ModalController,
  settledRun,
  useGuardedAction,
  useLeaveModal,
  useModalController,
  useRequestClose,
  useUnsavedChanges,
} from "@/client/components/Modal";

// A modal whose whole body is its `description`, i.e. no children at all.
function DescribedModal({
  description = "This cannot be undone.",
  body,
}: {
  description?: string;
  body?: ReactNode;
} = {}) {
  const modal = useModalController();
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current) return;
    openedRef.current = true;
    modal.open();
  }, [modal]);
  return (
    <Modal
      modal={modal}
      title="Confirm"
      description={description}
      footer={<button type="button">Cancel</button>}
    >
      {body}
    </Modal>
  );
}

function ControlledModal({
  initial = true,
  closeOnOutsideClick,
  unsavedChanges,
  closeDisabled,
  holdBackWhileCloseDisabled,
}: {
  initial?: boolean;
  closeOnOutsideClick?: boolean;
  unsavedChanges?: boolean;
  closeDisabled?: boolean;
  holdBackWhileCloseDisabled?: boolean;
}) {
  const modal = useModalController();
  // NOTE: fire open() exactly once on mount. `modal` identity changes whenever
  // internal state flips, so depending on it would re-open the dialog after
  // Esc closes it and break the test.
  const openedRef = useRef(false);
  useEffect(() => {
    if (!initial || openedRef.current) return;
    openedRef.current = true;
    modal.open();
  }, [initial, modal]);
  return (
    <Modal
      modal={modal}
      title="Confirm"
      footer={<button type="button">Cancel</button>}
      closeOnOutsideClick={closeOnOutsideClick}
      unsavedChanges={unsavedChanges}
      closeDisabled={closeDisabled}
      holdBackWhileCloseDisabled={holdBackWhileCloseDisabled}
    >
      <p>Body content</p>
    </Modal>
  );
}

describe("Modal", () => {
  afterEach(() => cleanup());

  test("renders title and body when open", () => {
    render(<ControlledModal />);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Confirm")).toBeInTheDocument();
    expect(screen.getByText("Body content")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1252, from fullstack-master#850. happy-dom lays nothing out, so the cap
  // is read from the classes: the title scrolls on its own past a quarter of the viewport, and the
  // header never grows past it. The footer staying on a short screen is the layout check's.
  test("a long title is capped and scrolls on its own, so the footer keeps its room", () => {
    render(<ControlledModal />);
    const title = screen.getByRole("heading", { name: "Confirm" });
    expect(title.className.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "max-h-[25dvh]",
        "overflow-y-auto",
        "min-w-0",
        "break-words",
      ]),
    );
  });

  test("a description with no body shrinks and scrolls, so the footer keeps its room", () => {
    render(<DescribedModal />);
    const description = screen.getByText("This cannot be undone.");
    expect(description.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["min-h-0", "shrink", "overflow-y-auto"]),
    );
  });

  // NOTE: fullstack-master#866. Beside a body the body is the part that gives up its height, so a
  // short description is never squeezed into a scroll of one line; a long one stops at a cap.
  test("beside a body the description keeps its height up to a cap", () => {
    render(<DescribedModal description="Short." body={<p>Body</p>} />);
    const classes = screen.getByText("Short.").className.split(/\s+/);
    expect(classes).toEqual(
      expect.arrayContaining(["shrink-0", "max-h-[25dvh]", "overflow-y-auto"]),
    );
    expect(classes).not.toContain("shrink");
  });

  // NOTE: fullstack-master#874. Below 30rem of height the caps give way and the dialog's parts scroll
  // together, so one scroll reaches every action; the layout check measures it in a browser. The
  // scroll is not the dialog's own, which would clip the layers portaled into it (#1292).
  test("on a very short window the dialog's parts scroll together and keep their natural height", () => {
    render(<DescribedModal body={<p>Body</p>} />);
    const dialog = screen.getByRole("dialog");
    expect(dialog.className).not.toContain("overflow");
    const scroller = dialog.querySelector("[data-modal-scroll]");
    expect(scroller?.className).toContain(
      "[@media(max-height:30rem)]:overflow-y-auto",
    );
    expect(
      scroller?.contains(screen.getByRole("button", { name: "Cancel" })),
    ).toBe(true);
    expect(
      screen.getByRole("heading", { name: "Confirm" }).className,
    ).toContain("[@media(max-height:30rem)]:max-h-none");
    expect(screen.getByText("This cannot be undone.").className).toContain(
      "[@media(max-height:30rem)]:shrink-0",
    );
    expect(dialog.querySelector("[data-modal-body]")?.className).toContain(
      "[@media(max-height:30rem)]:flex-none",
    );
  });

  // NOTE: fazer-ai/projects#1292. The row is each dialog's own, so the footer is what makes it wrap;
  // the layout check measures the buttons at 320px.
  test("the footer makes the row the dialog gives it wrap", () => {
    render(<DescribedModal />);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel.parentElement).toHaveClass("*:flex-wrap");
  });

  // NOTE: review r1 of #1262. A dialog with no title lays out its own bounded body with a scroll of
  // its own (the attachment viewer), so the short-window fallback leaves it alone.
  test("a dialog without a title keeps its bounded body on a very short window", () => {
    function Untitled() {
      const modal = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal modal={modal} ariaLabel="Viewer">
          <p>Preview</p>
        </Modal>
      );
    }
    render(<Untitled />);
    const dialog = screen.getByRole("dialog");
    expect(
      dialog.querySelector("[data-modal-scroll]")?.className,
    ).not.toContain("[@media(max-height:30rem)]");
    expect(dialog.querySelector("[data-modal-body]")?.className).not.toContain(
      "[@media(max-height:30rem)]",
    );
  });

  // NOTE: review r1 of #1262. With header actions the dialog focuses Close itself on open; below
  // 30rem the dialog scrolls and the title is uncapped, so a scroll to Close would hide where a
  // long title starts.
  test("with header actions, Close takes the focus on open without scrolling the dialog", async () => {
    const calls: (FocusOptions | undefined)[] = [];
    const original = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function (this: HTMLElement, options) {
      if (this.getAttribute("aria-label") === "Close") calls.push(options);
      return original.call(this, options);
    };
    function WithActions() {
      const modal = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal
          modal={modal}
          title="Comments"
          headerActions={<button type="button">Subscribe</button>}
        >
          <p>Body</p>
        </Modal>
      );
    }
    try {
      render(<WithActions />);
      await waitFor(() => expect(calls.length).toBeGreaterThan(0));
      expect(calls[0]).toEqual({ preventScroll: true });
    } finally {
      HTMLElement.prototype.focus = original;
    }
  });

  // NOTE: happy-dom lays nothing out, so the heights are answered the way a capped title that
  // overflows answers them.
  test("a title that overflows takes a tab stop, one that fits takes none", () => {
    const proto = HTMLElement.prototype;
    const scroll = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    const client = Object.getOwnPropertyDescriptor(proto, "clientHeight");
    let overflow = false;
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get: () => (overflow ? 200 : 80),
    });
    Object.defineProperty(proto, "clientHeight", {
      configurable: true,
      get: () => 80,
    });
    try {
      const { unmount } = render(<ControlledModal />);
      expect(
        screen
          .getByRole("heading", { name: "Confirm" })
          .getAttribute("tabindex"),
      ).toBeNull();
      unmount();
      overflow = true;
      render(<ControlledModal />);
      expect(
        screen
          .getByRole("heading", { name: "Confirm" })
          .getAttribute("tabindex"),
      ).toBe("0");
    } finally {
      if (scroll) Object.defineProperty(proto, "scrollHeight", scroll);
      else delete (proto as { scrollHeight?: number }).scrollHeight;
      if (client) Object.defineProperty(proto, "clientHeight", client);
      else delete (proto as { clientHeight?: number }).clientHeight;
    }
  });

  // Radix computes aria-describedby from <Dialog.Description> and the caller's
  // props are spread OVER it, so an unconditional aria-describedby={undefined}
  // (kept to silence the dev warning when there is no description) silently
  // strips the link on every modal that does have one.
  test("a description actually describes the dialog", () => {
    render(<DescribedModal />);

    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(
      "This cannot be undone.",
    );
  });

  test("still acknowledges the absence of a description", () => {
    render(<ControlledModal />);

    // The key must stay present-but-undefined here, or Radix warns in dev.
    expect(screen.getByRole("dialog")).not.toHaveAttribute("aria-describedby");
  });

  test("does not render when closed", () => {
    render(<ControlledModal initial={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("closes when Esc is pressed", () => {
    render(<ControlledModal />);
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("exposes close button with aria-label", () => {
    render(<ControlledModal />);
    expect(
      screen.getByRole("button", { name: /^close$/i }),
    ).toBeInTheDocument();
  });

  test("Esc still closes when closeOnOutsideClick is false", () => {
    render(<ControlledModal closeOnOutsideClick={false} />);
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a stray pointerup outside does not close", () => {
    render(<ControlledModal />);
    fireEvent.pointerUp(document.body);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  // NOTE: stacking is asserted through DOM order, which is what actually decides
  // it now: every layer sits on --z-modal and Radix appends each open dialog's
  // portal to the end of <body>. `querySelectorAll` returns document order, so
  // the index of each dialog in the list IS its paint order.
  test("nested Modal stacks above its parent by DOM order", () => {
    function Nested() {
      const parent = useModalController();
      const child = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        parent.open();
        child.open();
      }, [parent, child]);
      return (
        <Modal modal={parent} title="Parent">
          <Modal modal={child} title="Child">
            <p>Child body</p>
          </Modal>
        </Modal>
      );
    }
    const { baseElement } = render(<Nested />);
    const dialogs = Array.from(
      baseElement.querySelectorAll<HTMLElement>('[role="dialog"]'),
    );
    expect(dialogs.length).toBe(2);
    const [parent, child] = dialogs as [HTMLElement, HTMLElement];
    expect(parent.textContent).toContain("Parent");
    expect(child.textContent).toContain("Child body");
    // No inline z-index on either: both carry the same z-(--z-modal) class.
    expect(parent.style.zIndex).toBe("");
    expect(child.style.zIndex).toBe("");
  });

  test("sibling modals stack in open order, not render order", () => {
    let controllers: {
      first: ModalController;
      second: ModalController;
    } | null = null;

    function Siblings() {
      const first = useModalController();
      const second = useModalController();
      controllers = { first, second };
      return (
        <>
          <Modal modal={first} title="First">
            <p>first body</p>
          </Modal>
          <Modal modal={second} title="Second">
            <p>second body</p>
          </Modal>
        </>
      );
    }

    const { baseElement } = render(<Siblings />);
    const open = (which: "first" | "second") => {
      const controller = controllers?.[which];
      if (!controller) throw new Error("controllers not captured");
      act(() => controller.open());
    };

    // Open the SECOND one first: if stacking followed render order rather than
    // open order, the assertions below would come out reversed.
    open("second");
    open("first");

    const dialogs = Array.from(
      baseElement.querySelectorAll<HTMLElement>('[role="dialog"]'),
    );
    expect(dialogs.length).toBe(2);
    const [below, above] = dialogs as [HTMLElement, HTMLElement];
    expect(below.textContent).toContain("second body");
    expect(above.textContent).toContain("first body");
    expect(dialogs.every((dialog) => dialog.style.zIndex === "")).toBe(true);
  });
});

describe("Modal unsaved-changes guard", () => {
  afterEach(() => cleanup());

  function dialogTitled(title: string): HTMLElement | undefined {
    return Array.from(
      document.querySelectorAll<HTMLElement>('[role="dialog"]'),
    ).find((dialog) => dialog.textContent?.includes(title));
  }

  test("a clean modal still closes on Esc", () => {
    render(<ControlledModal />);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("a dirty modal asks instead of closing", () => {
    render(<ControlledModal unsavedChanges />);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(dialogTitled("Discard changes?")).toBeDefined();
    expect(dialogTitled("Body content")).toBeDefined();
  });

  test("Keep editing dismisses the confirmation and keeps the modal", () => {
    render(<ControlledModal unsavedChanges />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));

    expect(dialogTitled("Discard changes?")).toBeUndefined();
    expect(dialogTitled("Body content")).toBeDefined();
  });

  test("Discard closes the modal", () => {
    render(<ControlledModal unsavedChanges />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    expect(dialogTitled("Discard changes?")).toBeUndefined();
    expect(dialogTitled("Body content")).toBeUndefined();
  });

  test("the X button goes through the same guard", () => {
    render(<ControlledModal unsavedChanges />);

    fireEvent.click(screen.getByRole("button", { name: /^close$/i }));

    expect(dialogTitled("Discard changes?")).toBeDefined();
    expect(dialogTitled("Body content")).toBeDefined();
  });

  // The body path: a child component reports its own dirty state, which the
  // wrapper does not know about.
  test("a body reporting through useUnsavedChanges also guards", () => {
    function DirtyBody() {
      useUnsavedChanges(true);
      return <p>Body content</p>;
    }
    function WithDirtyBody() {
      const modal = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal modal={modal} title="Confirm">
          <DirtyBody />
        </Modal>
      );
    }

    render(<WithDirtyBody />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(dialogTitled("Discard changes?")).toBeDefined();
  });

  // The footer is rendered by the component that OWNS the modal, outside the
  // context its body sees, so the guarded close is handed to it as an argument.
  // A Cancel button wired to modal.close() drops the user's input without asking.
  test("a footer action can close through the guard", () => {
    function WithFooterCancel() {
      const modal = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal
          modal={modal}
          title="Confirm"
          unsavedChanges
          footer={({ requestClose }) => (
            <button type="button" onClick={requestClose}>
              Cancel
            </button>
          )}
        >
          <p>Body content</p>
        </Modal>
      );
    }

    render(<WithFooterCancel />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(dialogTitled("Discard changes?")).toBeDefined();
    expect(dialogTitled("Body content")).toBeDefined();

    // NOTE: `onClick={requestClose}` (the documented footer wiring) hands `requestClose` the click
    // event as its first argument, not a caller-supplied action. Confirming Discard is what actually
    // invokes whatever `requestClose` decided to run: it used to be that event itself, which threw
    // `TypeError: run is not a function` instead of closing the modal (a review finding on this
    // round's PR).
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(dialogTitled("Discard changes?")).toBeUndefined();
    expect(dialogTitled("Body content")).toBeUndefined();
  });

  // Sibling of the test above, for the path where the guard is NOT active: `requestClose` runs
  // immediately rather than through the confirmation dialog, so the event-as-action bug threw
  // synchronously on click instead of on a later Discard.
  test("a footer action bound bare (`onClick={requestClose}`) closes even with nothing unsaved", () => {
    function WithFooterCancel() {
      const modal = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal
          modal={modal}
          title="Confirm"
          footer={({ requestClose }) => (
            <button type="button" onClick={requestClose}>
              Cancel
            </button>
          )}
        >
          <p>Body content</p>
        </Modal>
      );
    }

    render(<WithFooterCancel />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(dialogTitled("Body content")).toBeUndefined();
  });

  test("a footer wired straight to requestClose closes without throwing, even when nothing is dirty", () => {
    // NOTE: `onClick={requestClose}` (bare, no wrapping arrow function) hands React's own
    // SyntheticEvent through as `requestClose`'s `action` argument. With nothing dirty,
    // `requestClose` skips the discard-confirmation branch (the one the test above covers) and
    // calls `run()` directly — `action` (the event) is truthy, so it was taken as `run` itself
    // and calling a SyntheticEvent threw. Six call sites across five modals did exactly this
    // (round 12 review); `requestClose` now ignores a non-function `action` instead of assuming
    // every caller wraps it correctly.
    function WithBareFooterCancel() {
      const modal = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal
          modal={modal}
          title="Confirm"
          footer={({ requestClose }) => (
            <button type="button" onClick={requestClose}>
              Cancel
            </button>
          )}
        >
          <p>Body content</p>
        </Modal>
      );
    }

    render(<WithBareFooterCancel />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  // happy-dom does not implement `history.state` (stays null across pushState) and its `back()`
  // dispatches popstate SYNCHRONOUSLY, so the sentinel state machine this test depends on is
  // invisible to it: every assertion below would pass against a broken implementation too. This is
  // the same double `unsavedGuard.test.ts` uses to model the only two things that matter, state that
  // survives a push and a `back()` whose popstate lands LATER, on its own fake `window.history`
  // rather than the real, process-wide one (shared by every other test file in this run).
  function installFakeHistory() {
    const stack: unknown[] = [{ route: "previous" }, { route: "current" }];
    let index = 1;
    let backCalls = 0;
    const fake = {
      get length() {
        return stack.length;
      },
      get state() {
        return stack[index];
      },
      pushState(state: unknown) {
        stack.length = index + 1;
        stack.push(state);
        index += 1;
      },
      replaceState(state: unknown) {
        stack[index] = state;
      },
      back() {
        backCalls += 1;
        setTimeout(() => {
          if (index > 0) index -= 1;
          window.dispatchEvent(new Event("popstate"));
        }, 0);
      },
    };
    const original = Object.getOwnPropertyDescriptor(window, "history");
    Object.defineProperty(window, "history", {
      value: fake,
      configurable: true,
      writable: true,
    });
    return {
      backCalls: () => backCalls,
      restore() {
        if (original) Object.defineProperty(window, "history", original);
      },
    };
  }

  // A caller-supplied `action` (TaskLinks navigating to a linked task, not an ordinary close) has to
  // wait for the Back-guard's own cleanup traversal to land, or it replaces the view's history entry
  // while the guard's sentinel still sits above it (round 3 review). Releasing the guard queues a
  // real `history.back()`; the previous version ran `action` immediately instead, before that
  // traversal had even started.
  test("a caller-supplied action waits for the Back-guard's cleanup traversal, not running right away", async () => {
    const fake = installFakeHistory();
    const order: string[] = [];

    // A body button, not the `footer` render-prop: the footer's own `requestClose` is narrowed to
    // the ordinary close (`() => void`), same as TaskLinks reaches it through `useRequestClose()`
    // from inside the panel's body. `onGo` stands in for what a real navigation does to this dirty
    // body: it leaves. Without that, the modal would still read as dirty once the guard settles and
    // re-arm a sentinel this test never releases, leaking into whichever test runs next.
    function LinkInBody({ onGo }: { onGo: () => void }) {
      const requestClose = useRequestClose();
      return (
        <button
          type="button"
          onClick={() =>
            requestClose(() => {
              order.push("action");
              onGo();
            })
          }
        >
          Go elsewhere
        </button>
      );
    }
    function WithAction() {
      const modal = useModalController();
      const [dirty, setDirty] = useState(true);
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal modal={modal} title="Confirm" unsavedChanges={dirty}>
          <p>Body content</p>
          <LinkInBody onGo={() => setDirty(false)} />
        </Modal>
      );
    }

    try {
      render(<WithAction />);
      fireEvent.click(screen.getByRole("button", { name: "Go elsewhere" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));

      // The guard's release is synchronous (disarm() runs in the same commit as the Discard click),
      // but the fake's `back()` only schedules its popstate; the action must still be waiting for it.
      expect(fake.backCalls()).toBe(1);
      expect(order).toEqual([]);

      // NOTE: round 39 review (r39 review-loop) — this used to be a fixed `setTimeout(..., 10)`
      // wrapped in `act`, betting that 10ms is always enough for the fake's own `setTimeout(..., 0)`
      // to fire. It is not: measured failing in CI (never locally) alongside an unrelated,
      // order-dependent leak, both real-timer flakes exposed by the same busier CI runner.
      // `waitFor` polls for the actual signal instead of a wall-clock guess, so it settles the
      // instant the scheduled popstate actually runs, however long that takes.
      await waitFor(() => expect(order).toEqual(["action"]));
    } finally {
      fake.restore();
    }
  });

  // NOTE: fazer-ai/projects#388. Two dirty modals that are not nested (the task panel over a
  // project's comments sheet) answer one navigation in a chain: the panel's guard, then the sheet's
  // (`guardNavigation`). The panel's Discard used to run its action, which only opened the sheet's
  // confirmation, and then re-arm its Back guard: after the sheet's Discard the navigation pushed
  // over the panel's new sentinel, an extra Back step. Every guard in the chain stays released until
  // the chain ends, and a Keep editing further down gives the panel its guard back.
  function StackedGuards({
    onNavigate,
    guards,
  }: {
    onNavigate: () => void;
    guards: {
      panel?: (action: () => void) => void;
      sheet?: (action: () => void) => void;
    };
  }) {
    const panel = useModalController();
    const sheet = useModalController();
    const [dirty, setDirty] = useState(true);
    const [sheetMounted, setSheetMounted] = useState(true);
    const openedRef = useRef(false);
    useEffect(() => {
      if (openedRef.current) return;
      openedRef.current = true;
      sheet.open();
      panel.open();
    }, [panel, sheet]);
    function Publish({ as }: { as: "panel" | "sheet" }) {
      guards[as] = useGuardedAction();
      return null;
    }
    return (
      <>
        {sheetMounted && (
          <Modal modal={sheet} title="Sheet" unsavedChanges={dirty}>
            <Publish as="sheet" />
          </Modal>
        )}
        <button type="button" onClick={() => sheet.close()}>
          Close sheet
        </button>
        <button
          type="button"
          onClick={() => {
            guards.sheet = undefined;
            setSheetMounted(false);
          }}
        >
          Remove sheet
        </button>
        <Modal modal={panel} title="Panel" unsavedChanges={dirty}>
          <Publish as="panel" />
          <button
            type="button"
            onClick={() =>
              guards.panel?.(() =>
                guards.sheet?.(() => {
                  // NOTE: what the real navigation does: the drafts are left behind and a new entry
                  // is pushed.
                  setDirty(false);
                  window.history.pushState({ route: "next" }, "");
                  onNavigate();
                }),
              )
            }
          >
            Open notification
          </button>
        </Modal>
      </>
    );
  }

  test("two stacked dirty guards end in one navigation, with no sentinel left under it", async () => {
    const fake = installFakeHistory();
    const navigations: string[] = [];
    try {
      render(
        <StackedGuards
          guards={{}}
          onNavigate={() => navigations.push("next")}
        />,
      );
      fireEvent.click(await screen.findByText("Open notification"));
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(
          1,
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(navigations).toEqual(["next"]));
      await waitFor(() =>
        expect(window.history.state).toEqual({ route: "next" }),
      );
      // NOTE: the view's entry, then the navigation: no Back-guard sentinel left between them, so
      // Back goes one step.
      expect(window.history.length).toBe(3);
    } finally {
      fake.restore();
    }
  });

  test("Keep editing in the second confirmation leaves the panel guarded and goes nowhere", async () => {
    const fake = installFakeHistory();
    const navigations: string[] = [];
    try {
      render(
        <StackedGuards
          guards={{}}
          onNavigate={() => navigations.push("next")}
        />,
      );
      fireEvent.click(await screen.findByText("Open notification"));
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Keep editing" }),
      );
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Discard" })).toBeNull(),
      );
      expect(navigations).toEqual([]);
      // NOTE: the panel asks again on the next way out: its Discard is the first of two
      // confirmations, so the page does not change until the sheet's.
      fireEvent.click(await screen.findByText("Open notification"));
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(
          1,
        ),
      );
      expect(navigations).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(navigations).toEqual(["next"]));
    } finally {
      fake.restore();
    }
  });

  test("a sheet closed while its confirmation is up gives the panel its guard back", async () => {
    const fake = installFakeHistory();
    const navigations: string[] = [];
    try {
      render(
        <StackedGuards
          guards={{}}
          onNavigate={() => navigations.push("next")}
        />,
      );
      fireEvent.click(await screen.findByText("Open notification"));
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(
          1,
        ),
      );
      fireEvent.click(screen.getByText("Close sheet"));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Discard" })).toBeNull(),
      );
      expect(navigations).toEqual([]);
      // NOTE: with the sheet gone only the panel asks, and it does ask.
      fireEvent.click(await screen.findByText("Open notification"));
      expect(
        await screen.findByRole("button", { name: "Discard" }),
      ).toBeTruthy();
      expect(navigations).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(navigations).toEqual(["next"]));
    } finally {
      fake.restore();
    }
  });

  test("a sheet removed while its confirmation is up gives the panel its guard back", async () => {
    const fake = installFakeHistory();
    const navigations: string[] = [];
    try {
      render(
        <StackedGuards
          guards={{}}
          onNavigate={() => navigations.push("next")}
        />,
      );
      fireEvent.click(await screen.findByText("Open notification"));
      fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
      await waitFor(() =>
        expect(screen.getAllByRole("button", { name: "Discard" })).toHaveLength(
          1,
        ),
      );
      fireEvent.click(screen.getByText("Remove sheet"));
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: "Discard" })).toBeNull(),
      );
      // NOTE: the panel asks again, first.
      fireEvent.click(await screen.findByText("Open notification"));
      expect(
        await screen.findByRole("button", { name: "Discard" }),
      ).toBeTruthy();
      expect(navigations).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    } finally {
      fake.restore();
    }
  });

  test("a way out answers false only when the reader kept the draft", async () => {
    expect(await settledRun(undefined)).toBe(true);
    expect(await settledRun(true)).toBe(true);
    expect(await settledRun(false)).toBe(false);
    expect(await settledRun(Promise.resolve(false))).toBe(false);
    expect(await settledRun(Promise.resolve(undefined))).toBe(true);
  });

  // NOTE: Codex r3 on #428. Discard on a way out that closes the modal itself (the ordinary close,
  // or an action that ends in one) answered false: the close ran the closed-modal cleanup first,
  // which took the waiting answer as a confirmation left behind.
  function ClosingWayOut({
    answers,
    action,
  }: {
    answers: boolean[];
    action: "close" | "custom";
  }) {
    const modal = useModalController();
    const openedRef = useRef(false);
    useEffect(() => {
      if (openedRef.current) return;
      openedRef.current = true;
      modal.open();
    }, [modal]);
    function Leave() {
      const requestClose = useRequestClose();
      return (
        <button
          type="button"
          onClick={() =>
            void requestClose(
              action === "custom" ? () => modal.close() : undefined,
            ).then((went) => answers.push(went))
          }
        >
          Leave
        </button>
      );
    }
    return (
      <Modal modal={modal} title="Closing" unsavedChanges>
        <Leave />
      </Modal>
    );
  }

  for (const action of ["close", "custom"] as const) {
    test(`Discard on a way out that closes the modal answers true (${action})`, async () => {
      const fake = installFakeHistory();
      const answers: boolean[] = [];
      try {
        render(<ClosingWayOut answers={answers} action={action} />);
        fireEvent.click(await screen.findByText("Leave"));
        fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
        await waitFor(() => expect(answers).toEqual([true]));
        expect(screen.queryByText("Leave")).toBeNull();
      } finally {
        fake.restore();
      }
    });
  }

  // NOTE: Codex r4 on #291. A modal opened from inside a dirty one (the attachment viewer over a task
  // panel with a draft) used to answer a way out with its own guard alone: clean, it closed and
  // navigated, and the draft below was gone with no question. Every way out that starts in a nested
  // modal now goes through each dirty ancestor's guard, nearest first.
  function NestedOverDirty({
    order,
    outerDirty = true,
  }: {
    order: string[];
    outerDirty?: boolean;
  }) {
    const outer = useModalController();
    const inner = useModalController();
    const [dirty, setDirty] = useState(outerDirty);
    const openedRef = useRef(false);
    useEffect(() => {
      if (openedRef.current) return;
      openedRef.current = true;
      outer.open();
      inner.open();
    }, [outer, inner]);
    function Ways() {
      const leave = useLeaveModal();
      const guarded = useGuardedAction();
      return (
        <>
          <button
            type="button"
            onClick={() =>
              leave(() => {
                order.push("left");
                setDirty(false);
              })
            }
          >
            Leave to a page
          </button>
          <button
            type="button"
            onClick={() =>
              guarded(() => {
                order.push("guarded");
                setDirty(false);
              })
            }
          >
            Guarded action
          </button>
        </>
      );
    }
    return (
      <Modal modal={outer} title="Outer" unsavedChanges={dirty}>
        <p>Outer body</p>
        <Modal modal={inner} title="Inner">
          <Ways />
        </Modal>
      </Modal>
    );
  }

  for (const way of ["Leave to a page", "Guarded action"] as const) {
    test(`${way} from a clean modal nested in a dirty one asks the dirty one first, and Keep editing keeps both open and runs nothing`, async () => {
      const fake = installFakeHistory();
      const order: string[] = [];
      try {
        render(<NestedOverDirty order={order} />);
        fireEvent.click(screen.getByRole("button", { name: way }));
        expect(dialogTitled("Discard changes?")).toBeDefined();
        fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
        await act(async () => {});
        expect(order).toEqual([]);
        expect(dialogTitled("Inner")).toBeDefined();
        expect(dialogTitled("Outer")).toBeDefined();
      } finally {
        fake.restore();
      }
    });
  }

  test("leaving from the nested modal after Discard runs the navigation once and closes the nested modal", async () => {
    const fake = installFakeHistory();
    const order: string[] = [];
    try {
      render(<NestedOverDirty order={order} />);
      fireEvent.click(screen.getByRole("button", { name: "Leave to a page" }));
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(order).toEqual(["left"]));
      await waitFor(() => expect(dialogTitled("Inner")).toBeUndefined());
    } finally {
      fake.restore();
    }
  });

  test("with nothing dirty anywhere, leaving from the nested modal asks nothing and goes", async () => {
    const order: string[] = [];
    render(<NestedOverDirty order={order} outerDirty={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Leave to a page" }));
    expect(dialogTitled("Discard changes?")).toBeUndefined();
    await waitFor(() => expect(order).toEqual(["left"]));
  });

  // The warning carries the consequence of the destructive answer, so it has to
  // reach the dialog: as a loose <p> a screen reader announces the title alone.
  test("the confirmation announces what is at stake", async () => {
    render(<ControlledModal unsavedChanges />);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    const confirmation = dialogTitled("Discard changes?");
    expect(confirmation).toBeDefined();
    expect(confirmation).toHaveAccessibleDescription(
      "You have unsaved changes. If you leave now, they will be lost.",
    );
  });

  // Two stacked modals, both dirty. Back must address the one on top, which is
  // the one opened LAST, even though it was already dirty the moment it opened
  // and never went through a "turned dirty" transition of its own.
  test("Back addresses the modal opened last, dirty from the start", () => {
    let openSecond: (() => void) | null = null;
    function TwoDirtyModals() {
      const first = useModalController();
      const second = useModalController();
      openSecond = () => second.open();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        first.open();
      }, [first]);
      return (
        <>
          <Modal modal={first} title="First" unsavedChanges>
            <p>First body</p>
          </Modal>
          <Modal modal={second} title="Second" unsavedChanges>
            <p>Second body</p>
          </Modal>
        </>
      );
    }

    render(<TwoDirtyModals />);
    act(() => openSecond?.());
    expect(dialogTitled("Second body")).toBeDefined();

    act(() => {
      window.dispatchEvent(new Event("popstate"));
    });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));

    // The one on top went away; the one underneath kept its unsaved body.
    expect(dialogTitled("Second body")).toBeUndefined();
    expect(dialogTitled("First body")).toBeDefined();
  });

  // Esc, the X and outside-click all check `closeDisabled` (onOpenChange, and
  // the X button's own `disabled`); Back reached the guard through a separate
  // path (useBackGuard, wired straight to requestClose) that did not, so an
  // in-flight submit could still be discarded from under itself by the
  // browser's Back button despite `closeDisabled`.
  //
  // REGRESSION: an earlier fix gated the guard's own registration on
  // `!closeDisabled` (`useBackGuard(guardActive && !closeDisabled, ...)`).
  // That unregisters the blocker while submitting, and `pushBackBlocker`'s
  // remover calls `disarm()` once no blocker is left, which pops the history
  // sentinel with a real `window.history.back()`. A synthetic `popstate`
  // dispatch does not perform real history navigation, so a test that only
  // checks the discard dialog stays green either way; asserting the sentinel
  // itself (`window.history.state`, same as `unsavedGuard.test.ts`) is what
  // catches it, because the buggy code never pushes one when `closeDisabled`
  // is already true on mount.
  test("Back does nothing while closeDisabled is true, dirty or not, and stays trapped", () => {
    // NOTE: the sentinel key can be left on `window.history.state` by an earlier test in this
    // file (the guard's history state is not reset between tests), so clear it first: a stale
    // `true` left over from another test's blocker would hide the very regression this test
    // exists to catch, exactly as observed when this assertion passed for the wrong reason
    // inside the full suite but correctly failed run in isolation.
    window.history.replaceState(null, "");
    render(<ControlledModal unsavedChanges closeDisabled />);

    expect(window.history.state?.__unsavedBackGuard).toBe(true);

    act(() => {
      window.dispatchEvent(new Event("popstate"));
    });

    expect(dialogTitled("Discard changes?")).toBeUndefined();
    expect(dialogTitled("Body content")).toBeDefined();
    // The blocker is still registered, so a SECOND real Back press would also
    // be trapped rather than falling through to actual navigation.
    expect(window.history.state?.__unsavedBackGuard).toBe(true);
  });

  // NOTE: fazer-ai/projects#985 (PR#986 r25). A clean confirmation whose action runs (the deletions'
  // "Schedule deletion") left Back to the page below, whose own guard offered Discard and left while
  // the request went on and scheduled. With `holdBackWhileCloseDisabled` Back is this modal's, and
  // does nothing, until the action settles; without it nothing changes.
  test("a clean modal holds Back while closeDisabled only when asked to", () => {
    window.history.replaceState(null, "");
    render(<ControlledModal closeDisabled />);
    expect(window.history.state?.__unsavedBackGuard).toBeUndefined();
    cleanup();

    window.history.replaceState(null, "");
    render(<ControlledModal closeDisabled holdBackWhileCloseDisabled />);
    expect(window.history.state?.__unsavedBackGuard).toBe(true);
    act(() => {
      window.dispatchEvent(new Event("popstate"));
    });
    expect(dialogTitled("Discard changes?")).toBeUndefined();
    expect(dialogTitled("Body content")).toBeDefined();
    expect(window.history.state?.__unsavedBackGuard).toBe(true);
  });

  // A save handler closes the modal directly; the guard is for the user backing
  // out, not for the code finishing the job.
  test("a programmatic close bypasses the guard", () => {
    let controller: ModalController<void> | null = null;
    function Programmatic() {
      const modal = useModalController();
      controller = modal;
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal modal={modal} title="Confirm" unsavedChanges>
          <p>Body content</p>
        </Modal>
      );
    }

    render(<Programmatic />);
    act(() => controller?.close());

    expect(dialogTitled("Discard changes?")).toBeUndefined();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

// Radix answers Escape from a capture listener on the document, before the
// focused element sees the key, so something inside that closes on Escape (a
// suggestion list) has to mark itself or the whole dialog goes with it.
describe("Modal and an inner Escape owner", () => {
  afterEach(() => cleanup());

  function EscapeOwner({ owns }: { owns: boolean }) {
    const modal = useModalController();
    const openedRef = useRef(false);
    useEffect(() => {
      if (openedRef.current) return;
      openedRef.current = true;
      modal.open();
    }, [modal]);
    return (
      <Modal modal={modal} title="Task" variant="side">
        <input
          aria-label="field"
          data-captures-escape={owns ? "true" : undefined}
        />
      </Modal>
    );
  }

  test("an element that captures Escape keeps the dialog open", () => {
    render(<EscapeOwner owns />);
    fireEvent.keyDown(screen.getByLabelText("field"), { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  test("without the mark, Escape from the same element closes it", () => {
    render(<EscapeOwner owns={false} />);
    fireEvent.keyDown(screen.getByLabelText("field"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

// NOTE: the side sheet (the task panel) is portaled outside <Layout>, so with viewport-fit=cover it
// has to pad the notch and the home indicator itself (Codex r1 on #203). happy-dom computes no
// env(), so this pins the utilities; the geometry is the browser's.
describe("Modal side sheet and the safe areas", () => {
  afterEach(() => cleanup());

  test("pads every safe-area edge on a phone, and not the left from md", () => {
    function Sheet() {
      const modal = useModalController();
      const openedRef = useRef(false);
      useEffect(() => {
        if (openedRef.current) return;
        openedRef.current = true;
        modal.open();
      }, [modal]);
      return (
        <Modal modal={modal} title="Task" variant="side">
          <p>body</p>
        </Modal>
      );
    }
    render(<Sheet />);
    const classes = screen.getByRole("dialog").className.split(/\s+/);
    for (const edge of ["top", "right", "bottom", "left"]) {
      expect(classes).toContain(`p${edge[0]}-[env(safe-area-inset-${edge})]`);
    }
    expect(classes).toContain("md:pl-0");
  });
});

// NOTE: fazer-ai/projects#250, reworked in bunfire#416 and ported back.
describe("Modal slides to the center of a new height until it is touched", () => {
  // NOTE: happy-dom has no layout, so the heights, the top and the observer are stand-ins, and it
  // drops an inline `top` written as `max()` over `dvh`, so the inline top of a slide is not read
  // here. What a real browser paints, frame by frame, is measured in layout-tests/layout.test.ts.
  let height = 0;
  // NOTE: null is "where the pin puts it": the top `--modal-top` resolves to, as a browser would
  // lay it out; a number stands for a top layout put somewhere else.
  let pinnedTop: number | null = null;
  let reduced = false;
  let observers: FakeObserver[] = [];
  const calls: string[] = [];
  class FakeObserver {
    targets = new Set<Element>();
    constructor(private cb: ResizeObserverCallback) {
      observers.push(this);
    }
    observe(target: Element) {
      calls.push("observe");
      this.targets.add(target);
    }
    unobserve(target: Element) {
      calls.push("unobserve");
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
    fire() {
      if (this.targets.size === 0) return;
      this.cb([], this as unknown as ResizeObserver);
    }
  }
  const fire = () =>
    act(() => {
      for (const observer of observers) observer.fire();
    });
  const originals = {
    offsetHeight: Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetHeight",
    ),
    offsetTop: Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "offsetTop",
    ),
    observer: globalThis.ResizeObserver,
    matchMedia: window.matchMedia,
  };
  beforeEach(() => {
    height = 0;
    pinnedTop = null;
    reduced = false;
    observers = [];
    calls.length = 0;
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get: () => height,
    });
    Object.defineProperty(HTMLElement.prototype, "offsetTop", {
      configurable: true,
      get(this: HTMLElement) {
        if (pinnedTop !== null) return pinnedTop;
        const pin = /calc\(50dvh - ([\d.]+)px\)/.exec(
          this.style.getPropertyValue("--modal-top"),
        );
        const half = pin ? Number(pin[1]) : height / 2;
        return Math.max(16, window.innerHeight / 2 - half);
      },
    });
    globalThis.ResizeObserver =
      FakeObserver as unknown as typeof ResizeObserver;
    window.matchMedia = ((query: string) => ({
      matches: reduced && query.includes("reduce"),
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
  });
  afterEach(() => {
    cleanup();
    for (const key of ["offsetHeight", "offsetTop"] as const) {
      const original = originals[key];
      if (original) Object.defineProperty(HTMLElement.prototype, key, original);
    }
    globalThis.ResizeObserver = originals.observer;
    window.matchMedia = originals.matchMedia;
  });

  let api: { open: () => void; close: () => void; rows: (n: number) => void };
  function Loading({ variant }: { variant?: "center" | "side" }) {
    const modal = useModalController();
    const [rows, setRows] = useState(1);
    api = { open: modal.open, close: modal.close, rows: setRows };
    return (
      <Modal modal={modal} title="Loading" variant={variant}>
        {Array.from({ length: rows }, (_, i) => (
          <p key={String(i)}>row</p>
        ))}
        <input aria-label="field" />
      </Modal>
    );
  }
  const dialog = () => screen.getByRole("dialog");
  const top = () => dialog().style.getPropertyValue("--modal-top");
  const center = (h: number) => `max(1rem, calc(50dvh - ${h / 2}px))`;
  // Opens at `h`, and lets the observer take its first report, the height of the first frame.
  const openAt = (h: number) => {
    render(<Loading />);
    height = h;
    act(() => api.open());
    fire();
  };
  const transitionEnd = (propertyName: string) => {
    const event = new Event("transitionend");
    Object.defineProperty(event, "propertyName", { value: propertyName });
    act(() => {
      dialog().dispatchEvent(event);
    });
  };

  test("opens centered on its first frame's height, with the entry zoom anchored at the top", () => {
    openAt(286);
    const classes = dialog().className.split(/\s+/);
    expect(classes).toContain("top-(--modal-top)");
    expect(classes).toContain("origin-top");
    expect(classes).not.toContain("-translate-y-1/2");
    expect(top()).toBe(center(286));
    expect(dialog().style.height).toBe("");
  });

  test("before it is touched, a change of height slides from the painted height to the new center", () => {
    openAt(200);
    pinnedTop = 300;
    calls.length = 0;
    height = 500;
    act(() => api.rows(9));
    fire();
    const style = dialog().style;
    expect(calls).toEqual(["unobserve"]);
    expect(style.height).toBe("500px");
    expect(style.overflow).toBe("hidden");
    expect(style.maxHeight).toBe("none");
    expect(style.transition).toContain("260ms");
    expect(style.transition).toContain("cubic-bezier(0.2, 0, 0, 1)");
    // NOTE: the pin is still the old height until the slide ends.
    expect(top()).toBe(center(200));
    transitionEnd("top");
    expect(top()).toBe(center(200));
    transitionEnd("height");
    expect(top()).toBe(center(500));
    expect(style.height).toBe("");
    expect(style.top).toBe("");
    expect(style.transition).toBe("");
    expect(style.maxHeight).toBe("");
    expect(style.overflow).toBe("");
    expect(calls).toEqual(["unobserve", "observe"]);
  });

  test("a slide is capped at the viewport less its margins", () => {
    openAt(200);
    height = window.innerHeight + 400;
    act(() => api.rows(30));
    fire();
    expect(dialog().style.height).toBe(`${window.innerHeight - 32}px`);
    transitionEnd("height");
    expect(top()).toBe(center(window.innerHeight - 32));
  });

  test("a change of height while it slides is picked up when it is observed again", () => {
    openAt(200);
    height = 500;
    act(() => api.rows(9));
    fire();
    // NOTE: unobserved while sliding, so this report never reaches the callback.
    height = 300;
    fire();
    expect(dialog().style.height).toBe("500px");
    transitionEnd("height");
    expect(top()).toBe(center(500));
    fire();
    expect(dialog().style.height).toBe("300px");
  });

  test("a slide whose transition never ends still settles", async () => {
    openAt(200);
    height = 400;
    act(() => api.rows(9));
    fire();
    await waitFor(() => expect(top()).toBe(center(400)), { timeout: 2000 });
    expect(dialog().style.height).toBe("");
  });

  for (const [gesture, act_] of [
    ["a pointerdown", (target: Element) => fireEvent.pointerDown(target)],
    ["a keydown", (target: Element) => fireEvent.keyDown(target, { key: "a" })],
  ] as const) {
    test(`after ${gesture} inside it, the top stays and the height changes at the bottom edge`, () => {
      openAt(200);
      act_(screen.getByLabelText("field"));
      pinnedTop = 300;
      height = 400;
      act(() => api.rows(9));
      fire();
      expect(dialog().style.height).toBe("");
      expect(top()).toBe(center(200));
      height = 120;
      act(() => api.rows(1));
      fire();
      expect(dialog().style.height).toBe("");
      expect(top()).toBe(center(200));
    });
  }

  test("a pointerdown or keydown outside it does not count as touching it", () => {
    openAt(200);
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document.body, { key: "a" });
    height = 400;
    act(() => api.rows(9));
    fire();
    expect(dialog().style.height).toBe("400px");
  });

  test("after it was touched, reaching the bottom edge with room above slides it to the center", () => {
    openAt(200);
    fireEvent.pointerDown(screen.getByLabelText("field"));
    fireEvent.pointerUp(document.body);
    pinnedTop = window.innerHeight / 2 - 100;
    // NOTE: what layout gives a pinned dialog cut by its max-height at the bottom margin.
    height = window.innerHeight - 16 - pinnedTop;
    act(() => api.rows(20));
    fire();
    expect(dialog().style.height).toBe(`${height}px`);
    transitionEnd("height");
    expect(top()).toBe(center(height));
  });

  test("with reduced motion it moves straight to the new center and is observed again a frame later", async () => {
    reduced = true;
    openAt(200);
    calls.length = 0;
    height = 500;
    act(() => api.rows(9));
    fire();
    expect(top()).toBe(center(500));
    expect(dialog().style.height).toBe("");
    expect(dialog().style.transition).toBe("");
    expect(calls).toEqual(["unobserve"]);
    await waitFor(() => expect(calls).toEqual(["unobserve", "observe"]));
  });

  test("a change of viewport size centers it at once on the height it has now", () => {
    openAt(200);
    fireEvent.pointerDown(screen.getByLabelText("field"));
    height = 600;
    act(() => api.rows(9));
    fire();
    expect(top()).toBe(center(200));
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(top()).toBe(center(600));
    expect(dialog().style.height).toBe("");
  });

  test("a change of viewport size in the middle of a slide drops it and centers at once", () => {
    openAt(200);
    height = 500;
    act(() => api.rows(9));
    fire();
    expect(dialog().style.height).toBe("500px");
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(top()).toBe(center(500));
    expect(dialog().style.height).toBe("");
    expect(dialog().style.transition).toBe("");
    transitionEnd("height");
    expect(top()).toBe(center(500));
  });

  test("a press inside it in the middle of a slide freezes the box where it is, until the frame after the pointer is up", async () => {
    openAt(200);
    pinnedTop = 250;
    height = 500;
    act(() => api.rows(9));
    fire();
    expect(dialog().style.transition).toContain("260ms");
    calls.length = 0;
    fireEvent.pointerDown(screen.getByLabelText("field"));
    const style = dialog().style;
    expect(style.transition).toBe("none");
    expect(style.height).not.toBe("");
    expect(top()).toBe(center(window.innerHeight - 2 * pinnedTop));
    // NOTE: the slide is over; its transitionend does not move the box to the center it was going to.
    transitionEnd("height");
    expect(top()).toBe(center(window.innerHeight - 2 * pinnedTop));
    expect(style.height).not.toBe("");
    fireEvent.pointerUp(document.body);
    // NOTE: still held through the click that follows the pointerup.
    expect(style.height).not.toBe("");
    await waitFor(() => expect(style.height).toBe(""));
    expect(style.transition).toBe("");
    expect(calls).toEqual(["observe"]);
  });

  test("a click on the X in the middle of a slide closes it with the box where it is painted", () => {
    openAt(200);
    pinnedTop = 250;
    height = 500;
    act(() => api.rows(9));
    fire();
    const node = dialog();
    const close = screen.getByRole("button", { name: "Close" });
    fireEvent.pointerDown(close);
    fireEvent.pointerUp(close);
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(node.style.height).not.toBe("");
    expect(node.style.top).toBe(`${pinnedTop}px`);
    expect(node.style.transition).toBe("none");
  });

  test("a new press before the frame after a pointerup keeps the box held", async () => {
    openAt(200);
    pinnedTop = 250;
    height = 500;
    act(() => api.rows(9));
    fire();
    const field = screen.getByLabelText("field");
    fireEvent.pointerDown(field);
    fireEvent.pointerUp(field);
    fireEvent.pointerDown(field);
    // NOTE: two frames, so the one the pointerup scheduled has run.
    for (const _ of [1, 2]) {
      await new Promise((resolve) =>
        requestAnimationFrame(() => resolve(null)),
      );
    }
    expect(dialog().style.height).not.toBe("");
    fireEvent.pointerUp(field);
    await waitFor(() => expect(dialog().style.height).toBe(""));
  });

  test("typing in it in the middle of a slide stops the box where it is, and lets the height go a frame later", async () => {
    openAt(200);
    pinnedTop = 250;
    height = 500;
    act(() => api.rows(9));
    fire();
    fireEvent.keyDown(screen.getByLabelText("field"), { key: "a" });
    expect(dialog().style.transition).toBe("none");
    expect(top()).toBe(center(window.innerHeight - 2 * pinnedTop));
    await waitFor(() => expect(dialog().style.height).toBe(""));
    expect(dialog().style.transition).toBe("");
  });

  // NOTE: happy-dom plays no exit animation, so the panel is gone right after the close; what is
  // read is the style the node was left with, which is what a browser paints while it fades out.
  test("a close in the middle of a slide leaves the box where it is painted", () => {
    openAt(200);
    pinnedTop = 250;
    height = 500;
    act(() => api.rows(9));
    fire();
    const node = dialog();
    act(() => api.close());
    expect(node.style.height).not.toBe("");
    expect(node.style.top).toBe(`${pinnedTop}px`);
    expect(node.style.transition).toBe("none");
  });

  test("an Esc in the middle of a slide closes it with the box where it is painted", () => {
    openAt(200);
    pinnedTop = 250;
    height = 500;
    act(() => api.rows(9));
    fire();
    const node = dialog();
    fireEvent.keyDown(screen.getByLabelText("field"), { key: "Escape" });
    expect(node.style.height).not.toBe("");
    expect(node.style.top).toBe(`${pinnedTop}px`);
    expect(node.style.transition).toBe("none");
  });

  test("a close with no slide running leaves nothing inline", () => {
    openAt(200);
    const node = dialog();
    act(() => api.close());
    expect(node.style.height).toBe("");
    expect(node.style.top).toBe("");
  });

  test("after it was touched, the slide from the bottom edge waits for the frame after the pointer is up", async () => {
    openAt(200);
    fireEvent.pointerDown(screen.getByLabelText("field"));
    pinnedTop = window.innerHeight / 2 - 100;
    height = window.innerHeight - 16 - pinnedTop;
    act(() => api.rows(20));
    fire();
    expect(dialog().style.height).toBe("");
    expect(top()).toBe(center(200));
    fireEvent.pointerUp(document.body);
    expect(dialog().style.height).toBe("");
    // NOTE: painted cut at that height while the pointer was down, so only the top moves now.
    await waitFor(() => expect(dialog().style.height).toBe(`${height}px`));
    expect(dialog().style.transition).toContain("260ms");
    transitionEnd("top");
    expect(top()).toBe(center(height));
  });

  // NOTE: the natural height is read through getComputedStyle with max-height lifted; that read is
  // the forced layout in which a browser grows the scroll area and clamps its scrollTop.
  const onLiftedRead = (fn: () => void) => {
    const original = window.getComputedStyle;
    const node = dialog();
    window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
      if (element === node && node.style.maxHeight === "none") fn();
      return original.call(window, element, pseudo);
    }) as typeof window.getComputedStyle;
    return () => {
      window.getComputedStyle = original;
    };
  };

  test("a report with the same height, a change of width only, measures nothing", () => {
    openAt(200);
    let lifted = 0;
    const restore = onLiftedRead(() => {
      lifted += 1;
    });
    try {
      fire();
      fire();
    } finally {
      restore();
    }
    expect(lifted).toBe(0);
    expect(dialog().style.height).toBe("");
  });

  test("measuring the natural height keeps where a scrolled body is", () => {
    openAt(200);
    fireEvent.pointerDown(screen.getByLabelText("field"));
    fireEvent.pointerUp(document.body);
    const scroller = screen.getByLabelText("field")
      .parentElement as HTMLElement;
    scroller.scrollTop = 120;
    expect(scroller.scrollTop).toBe(120);
    // NOTE: cut at the bottom edge, so the natural height is measured.
    pinnedTop = window.innerHeight / 2 - 100;
    height = window.innerHeight - 16 - pinnedTop;
    const restore = onLiftedRead(() => {
      scroller.scrollTop = 0;
    });
    try {
      act(() => api.rows(20));
      fire();
    } finally {
      restore();
    }
    expect(dialog().style.height).toBe(`${height}px`);
    expect(scroller.scrollTop).toBe(120);
  });

  test("a dialog that grew before the observer's first report is checked on that report", () => {
    render(<Loading />);
    height = 200;
    act(() => api.open());
    // NOTE: grown and cut at the bottom edge before the first report arrives.
    pinnedTop = window.innerHeight / 2 - 100;
    height = window.innerHeight - 16 - pinnedTop;
    act(() => api.rows(20));
    fire();
    expect(dialog().style.height).toBe(`${height}px`);
    transitionEnd("height");
    expect(top()).toBe(center(height));
  });

  // NOTE: a 900px viewport and an unchanged 865px dialog centered at 17.5px: the computed values are
  // fractional, and offsetTop rounds to 18, so `18 + 865` read as cut at the bottom edge.
  const atHalfPixel = (reducedMotionOn: boolean) => {
    reduced = reducedMotionOn;
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 900,
    });
    const original = window.getComputedStyle;
    window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
      const style = original.call(window, element, pseudo);
      if (element.getAttribute("role") !== "dialog") return style;
      return new Proxy(style, {
        get: (target, key) =>
          key === "top"
            ? "17.5px"
            : key === "height"
              ? "865px"
              : Reflect.get(target, key),
      });
    }) as typeof window.getComputedStyle;
    pinnedTop = 18;
    render(<Loading />);
    height = 865;
    act(() => api.open());
    return () => {
      window.getComputedStyle = original;
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    };
  };

  for (const reducedMotionOn of [false, true]) {
    test(`an unchanged dialog centered on a half pixel starts no slide${reducedMotionOn ? ", with reduced motion" : ""}`, () => {
      const restore = atHalfPixel(reducedMotionOn);
      try {
        const pin = top();
        calls.length = 0;
        fire();
        fire();
        expect(calls).toEqual([]);
        expect(dialog().style.height).toBe("");
        expect(dialog().style.transition).toBe("");
        expect(top()).toBe(pin);
      } finally {
        restore();
      }
    });
  }

  // NOTE: Radix keeps the panel mounted through its exit animation, and a reopen in that window gets
  // the same node back. happy-dom runs no CSS, so the exit animation is stubbed: Radix reads the
  // computed animation name, and when it changes on close it waits for an animationend that never
  // comes.
  const withExitAnimation = () => {
    const original = window.getComputedStyle;
    window.getComputedStyle = ((element: Element, pseudo?: string | null) => {
      const style = original.call(window, element, pseudo);
      if (element.getAttribute("role") !== "dialog") return style;
      return new Proxy(style, {
        get: (target, key) =>
          key === "animationName"
            ? element.getAttribute("data-state") === "closed"
              ? "exit"
              : "enter"
            : Reflect.get(target, key),
      });
    }) as typeof window.getComputedStyle;
    return () => {
      window.getComputedStyle = original;
    };
  };

  test("a reopen that gets back a panel closed while idle is centered on the height it has now", () => {
    const restore = withExitAnimation();
    try {
      openAt(200);
      fireEvent.pointerDown(screen.getByLabelText("field"));
      fireEvent.pointerUp(document.body);
      // NOTE: touched, so a change of height keeps the top and grows at the bottom edge.
      height = 500;
      act(() => api.rows(9));
      fire();
      expect(top()).toBe(center(200));
      const node = dialog();
      act(() => api.close());
      expect(node.isConnected).toBe(true);
      expect(node.dataset.state).toBe("closed");
      act(() => api.open());
      expect(dialog()).toBe(node);
      expect(top()).toBe(center(500));
    } finally {
      restore();
    }
  });

  test("a reopened panel starts untouched: a change of height slides it to the center again", () => {
    const restore = withExitAnimation();
    try {
      openAt(200);
      fireEvent.pointerDown(screen.getByLabelText("field"));
      fireEvent.pointerUp(document.body);
      const node = dialog();
      act(() => api.close());
      act(() => api.open());
      expect(dialog()).toBe(node);
      fire();
      height = 400;
      act(() => api.rows(9));
      fire();
      expect(dialog().style.height).toBe("400px");
    } finally {
      restore();
    }
  });

  // NOTE: a body that changes height in its own mount effect (a list whose data is already cached,
  // any setState on mount) commits after the pin was measured and before the baseline is read: the
  // baseline then matched the new height, the first report saw no change, and the untouched dialog
  // stayed centered on the height it had for one render.
  function ChangesOnMount({ to }: { to: number }) {
    const [loaded, setLoaded] = useState(false);
    useEffect(() => {
      height = to;
      setLoaded(true);
    }, [to]);
    return <p>{loaded ? "loaded" : "loading"}</p>;
  }
  function MountModal({ to }: { to: number }) {
    const modal = useModalController();
    api = { open: modal.open, close: modal.close, rows: () => {} };
    return (
      <Modal modal={modal} title="Mount">
        <ChangesOnMount to={to} />
      </Modal>
    );
  }

  for (const [label, to] of [
    ["grows", 300],
    ["shrinks", 120],
  ] as const) {
    test(`an untouched dialog whose body ${label} in a mount effect ends centered on its height`, () => {
      render(<MountModal to={to} />);
      height = 200;
      act(() => api.open());
      expect(screen.getByText("loaded")).toBeTruthy();
      fire();
      // NOTE: painted at its new height already, so only the top moves; the slide ends on `top`.
      expect(dialog().style.transition).toContain("260ms");
      expect(dialog().style.height).toBe(`${to}px`);
      transitionEnd("top");
      expect(top()).toBe(center(to));
      expect(dialog().style.height).toBe("");
    });
  }

  test("an untouched dialog whose body changes height in a mount effect moves straight to its center with reduced motion", () => {
    reduced = true;
    render(<MountModal to={300} />);
    height = 200;
    act(() => api.open());
    fire();
    expect(top()).toBe(center(300));
  });

  test("a new opening is centered on its own first frame", async () => {
    openAt(200);
    expect(top()).toBe(center(200));
    act(() => api.close());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    height = 300;
    act(() => api.open());
    expect(top()).toBe(center(300));
  });

  test("the side sheet is not pinned and does not slide", () => {
    render(<Loading variant="side" />);
    height = 200;
    act(() => api.open());
    fire();
    expect(top()).toBe("");
    expect(dialog().className).not.toContain("--modal-top");
    calls.length = 0;
    height = 500;
    act(() => api.rows(9));
    fire();
    expect(calls).toEqual([]);
    expect(dialog().style.height).toBe("");
    expect(dialog().style.transition).toBe("");
  });
});

// NOTE: outside-click dismissal is not unit-tested. It is owned by Radix's
// DismissableLayer, which dispatches deferred (on `click`, after `pointerup`)
// through layered document listeners that happy-dom does not reliably drive via
// fireEvent, and the veto in Modal.tsx keys off real pointer geometry. The three
// gestures that matter (a single click on the backdrop dismisses; a press that
// starts inside and is released outside does not; a press that starts on the
// backdrop and is released inside does not) were verified in a real browser.
// Re-verify there (or add e2e coverage) on any @radix-ui/react-dialog bump.

// NOTE: ported from fazer-ai/fullstack-master#921. A host or a token with no spaces wraps inside the
// dialog instead of widening it.
test("a long value with no spaces in the description wraps", () => {
  render(<DescribedModal />);
  const dialog = document.querySelector('[role="dialog"]');
  const id = dialog?.getAttribute("aria-describedby") ?? "";
  expect(document.getElementById(id)?.className.split(/\s+/)).toContain(
    "break-words",
  );
});
