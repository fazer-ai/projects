/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, render, screen } from "@testing-library/react";
import { type ReactNode, useEffect, useRef } from "react";
import type { ModalController } from "@/client/components/Modal";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

const { Modal, useModalController, useUnsavedChanges } = await import(
  "@/client/components/Modal"
);
const { ToastProvider, useToast } = await import("@/client/components/Toast");

// NOTE: fazer-ai/projects#334. A modal Radix dialog marks everything outside its content
// `aria-hidden` (`hideOthers`), except any element carrying `aria-live` and its ancestors. So the
// page's own live regions (the board's task count, the offline banner) stayed in the accessibility
// tree behind every modal, along with the landmarks around them. Measured by the DOM: an element
// is out of the tree when it or an ancestor is `aria-hidden="true"` or `inert`.
function exposed(element: Element): boolean {
  return !element.closest('[aria-hidden="true"], [inert]');
}

function dialogTitled(title: string): HTMLElement {
  const dialog = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"]'),
  ).find((candidate) => candidate.querySelector("h2")?.textContent === title);
  if (!dialog) throw new Error(`no dialog titled ${title}`);
  return dialog;
}

function toast(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    'li[data-swipe-direction][data-state="open"]',
  );
}

// NOTE: the toasts' list, found by structure so the test reads the same before and after the fix.
function viewport(): HTMLElement {
  const list = document.querySelector<HTMLElement>('[role="region"] > ol');
  if (!list) throw new Error("no toast viewport");
  return list;
}

// NOTE: by the DOM, not by role: behind a modal the button is `aria-hidden` and has no name.
function raiseButton(): HTMLButtonElement {
  const button = Array.from(document.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === "raise",
  );
  if (!button) throw new Error("no raise button");
  return button;
}

function Raise() {
  const { showToast } = useToast();
  return (
    <button type="button" onClick={() => showToast("Saved")}>
      raise
    </button>
  );
}

// NOTE: the shape of the board's toolbar: a landmark with a live count inside it.
function Page({ children }: { children?: ReactNode }) {
  return (
    <ToastProvider>
      <main aria-label="Board">
        <h1>Board</h1>
        <p data-testid="count" aria-live="polite">
          3 tasks
        </p>
        <div data-testid="banner" role="status" aria-live="polite">
          You are offline
        </div>
        <Raise />
      </main>
      <div data-testid="decor" aria-hidden="true">
        decor
      </div>
      {children}
    </ToastProvider>
  );
}

function Controlled({
  modal,
  title,
  children,
}: {
  modal: ModalController;
  title: string;
  children?: ReactNode;
}) {
  return (
    <Modal modal={modal} title={title}>
      <input aria-label={`${title} field`} />
      {children}
    </Modal>
  );
}

let panel: ModalController;
let inner: ModalController;

function Panel({ children }: { children?: ReactNode }) {
  panel = useModalController();
  return (
    <Controlled modal={panel} title="Panel">
      <p data-testid="panel-live" aria-live="polite">
        Repeats every week
      </p>
      {children}
    </Controlled>
  );
}

function Inner() {
  inner = useModalController();
  return <Controlled modal={inner} title="Confirm" />;
}

// NOTE: Radix keeps a closed dialog's content mounted through its exit animation, which happy-dom
// never plays; it unmounts on `animationend`, or at once when no animation is set.
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function leftovers(): Element[] {
  return Array.from(
    document.querySelectorAll("[aria-hidden], [inert], [data-aria-hidden]"),
  ).filter(
    (element) =>
      // NOTE: decorative icons and Radix's focus proxies carry their own `aria-hidden`.
      element.tagName.toLowerCase() !== "svg" &&
      (element as HTMLElement).dataset.testid !== "decor" &&
      !element.hasAttribute("data-radix-focus-guard") &&
      !(element as HTMLElement).dataset.radixToastFocusProxy,
  );
}

afterEach(() => cleanup());

describe("page live regions behind an open modal", () => {
  test("the page's live regions and the landmark around them are hidden", () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());

    expect(exposed(screen.getByTestId("count"))).toBe(false);
    expect(exposed(screen.getByTestId("banner"))).toBe(false);
    const main = screen.getByRole("main", { hidden: true });
    expect(exposed(main)).toBe(false);
    // NOTE: hidden by #334's walk, not by Radix's, which keeps a live region's ancestors.
    expect(main.hasAttribute("data-hidden-behind-dialog")).toBe(true);
    expect(exposed(dialogTitled("Panel"))).toBe(true);
  });

  test("a live region inside the open dialog stays exposed", () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());

    expect(exposed(screen.getByTestId("panel-live"))).toBe(true);
  });

  test("a modal over the panel hides the panel's live region too", () => {
    render(
      <Page>
        <Panel>
          <Inner />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    act(() => inner.open());

    expect(exposed(screen.getByTestId("panel-live"))).toBe(false);
    expect(exposed(screen.getByTestId("count"))).toBe(false);
    expect(exposed(dialogTitled("Confirm"))).toBe(true);
  });

  test("closing the modal over the panel gives the panel back, and the page stays hidden", async () => {
    render(
      <Page>
        <Panel>
          <Inner />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    act(() => inner.open());
    act(() => inner.close());
    await settle();

    expect(exposed(screen.getByTestId("panel-live"))).toBe(true);
    expect(exposed(dialogTitled("Panel"))).toBe(true);
    expect(exposed(screen.getByTestId("count"))).toBe(false);
  });

  test("the discard confirmation hides the panel's live region", () => {
    function Dirty() {
      useUnsavedChanges(true);
      return null;
    }
    render(
      <Page>
        <Panel>
          <Dirty />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    act(() => {
      screen.getByLabelText("Panel field").focus();
    });
    act(() => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });

    expect(exposed(dialogTitled("Discard changes?"))).toBe(true);
    expect(exposed(screen.getByTestId("panel-live"))).toBe(false);
    expect(exposed(screen.getByTestId("count"))).toBe(false);
  });

  test("opening and closing again and again leaves nothing hidden behind", async () => {
    render(
      <Page>
        <Panel>
          <Inner />
        </Panel>
      </Page>,
    );
    for (let round = 0; round < 3; round++) {
      act(() => panel.open());
      act(() => inner.open());
      act(() => inner.close());
      await settle();
      act(() => panel.close());
      await settle();
    }

    expect(leftovers()).toEqual([]);
    // NOTE: hidden by its own markup before any dialog opened, and still hidden after.
    expect(screen.getByTestId("decor").getAttribute("aria-hidden")).toBe(
      "true",
    );
    expect(exposed(screen.getByTestId("count"))).toBe(true);
    expect(exposed(screen.getByTestId("banner"))).toBe(true);
  });

  test("with no modal open nothing is hidden", () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );

    expect(leftovers()).toEqual([]);
  });
});

// NOTE: fazer-ai/projects#320 keeps the toasts exposed over a modal by giving the viewport
// `aria-live="off"`, relying on the same exception of `hideOthers`. Whichever lands first, the toasts
// must stay where Radix's rule and #320 put them: each case runs with the viewport without
// `aria-live` (main before #320, where Radix hides it) and with it (after #320).
describe.each([
  ["without aria-live", false],
  ['with aria-live="off"', true],
])("the toasts over a modal, viewport %s", (_label, off) => {
  function setUp(children: ReactNode) {
    render(<Page>{children}</Page>);
    if (off) viewport().setAttribute("aria-live", "off");
    else viewport().removeAttribute("aria-live");
  }

  test("the viewport is not hidden by anything but Radix's own rule", () => {
    setUp(<Panel />);
    act(() => panel.open());

    // NOTE: without `aria-live` Radix hides the viewport itself (#320); with `off` nothing may.
    expect(exposed(viewport())).toBe(off);
    expect(viewport().hasAttribute("data-hidden-behind-dialog")).toBe(false);
  });

  test("a toast raised over the panel and over a modal on top of it", () => {
    setUp(
      <Panel>
        <Inner />
      </Panel>,
    );
    act(() => panel.open());
    act(() => raiseButton().click());
    expect(toast()).not.toBeNull();
    expect(exposed(toast() as HTMLElement)).toBe(off);

    act(() => inner.open());
    expect(exposed(toast() as HTMLElement)).toBe(off);
    expect(exposed(screen.getByTestId("count"))).toBe(false);
  });

  test("the toast's announcement stays audible when a modal opens on top of it", async () => {
    setUp(<Panel />);
    act(() => raiseButton().click());
    // NOTE: Radix renders the announcement's text a frame after the toast.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    act(() => panel.open());

    const heard = Array.from(
      document.querySelectorAll('[aria-live]:not([aria-live="off"])'),
    )
      .filter(exposed)
      .filter((element) => (element.textContent ?? "").includes("Saved"));
    expect(heard).toHaveLength(1);
  });
});

// NOTE: Codex r1 on #335. Two sibling modals opened in one React batch mount both contents before
// either ref runs, so a walk per dialog hid each one from the other and both ended `aria-hidden`.
// The one on top is the last in the DOM (Radix portals each to the end of <body>).
describe("sibling modals opened in one batch", () => {
  let first: ModalController;
  let second: ModalController;
  function Siblings({ live }: { live?: boolean }) {
    first = useModalController();
    second = useModalController();
    return (
      <>
        <Controlled modal={first} title="First" />
        <Controlled modal={second} title="Second">
          {live && <p aria-live="polite">Saving</p>}
        </Controlled>
      </>
    );
  }

  test.each([
    ["without", false],
    ["with", true],
  ])(
    "the one on top is exposed and the other hidden, %s a live region in it",
    async (_label, live) => {
      render(
        <Page>
          <Siblings live={live} />
        </Page>,
      );
      // NOTE: async, so the microtasks after the commit run, as they do before a browser paints.
      await act(async () => {
        first.open();
        second.open();
      });

      expect(exposed(dialogTitled("Second"))).toBe(true);
      expect(exposed(dialogTitled("First"))).toBe(false);
      expect(exposed(screen.getByTestId("count"))).toBe(false);
    },
  );

  test("closing the one on top gives the other back", async () => {
    render(
      <Page>
        <Siblings />
      </Page>,
    );
    // NOTE: async, so the microtasks after the commit run, as they do before a browser paints.
    await act(async () => {
      first.open();
      second.open();
    });
    act(() => second.close());
    await settle();

    expect(exposed(dialogTitled("First"))).toBe(true);
    expect(exposed(screen.getByTestId("count"))).toBe(false);

    act(() => first.close());
    await settle();
    expect(leftovers()).toEqual([]);
  });
});

// NOTE: the watch on `aria-hidden` that answers Radix lives only while a dialog is open.
test("closing the last dialog stops watching the page", async () => {
  const Real = globalThis.MutationObserver;
  const watching = new Set<MutationObserver>();
  globalThis.MutationObserver = class extends Real {
    override observe(target: Node, options?: MutationObserverInit) {
      if (
        target === document.body &&
        options?.attributeFilter?.includes("aria-hidden")
      )
        watching.add(this);
      super.observe(target, options);
    }
    override disconnect() {
      watching.delete(this);
      super.disconnect();
    }
  };
  try {
    render(
      <Page>
        <Panel>
          <Inner />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    act(() => inner.open());
    expect(watching.size).toBe(1);
    act(() => inner.close());
    await settle();
    act(() => panel.close());
    await settle();

    expect(watching.size).toBe(0);
  } finally {
    globalThis.MutationObserver = Real;
  }
});

// NOTE: a modal opened by an effect, the way the task panel opens from the URL.
describe("a modal open on the first render", () => {
  test("hides the page's live regions too", () => {
    function OpenOnMount() {
      const modal = useModalController();
      const opened = useRef(false);
      useEffect(() => {
        if (opened.current) return;
        opened.current = true;
        modal.open();
      }, [modal]);
      return <Controlled modal={modal} title="Panel" />;
    }
    render(
      <Page>
        <OpenOnMount />
      </Page>,
    );

    expect(exposed(screen.getByTestId("count"))).toBe(false);
  });
});
