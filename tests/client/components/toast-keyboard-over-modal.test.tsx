/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import type { ModalController } from "@/client/components/Modal";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";

await stubModule("react-i18next", reactI18nextMock());

const { HelpPopover } = await import("@/client/components/HelpPopover");
const { Modal, useModalController } = await import("@/client/components/Modal");
const { ToastProvider, useToast } = await import("@/client/components/Toast");
const { useShortcut } = await import("@/client/hooks/useShortcut");

// NOTE: fazer-ai/projects#276. A modal Radix dialog traps the focus (FocusScope): any focus outside
// its content is taken back, so F8, the hotkey Radix gives the toasts' region, left the focus in the
// dialog, and a toast's action ("Undo") shown over the task panel could only be reached by mouse.
// Everything here is driven by keys only: what moves the focus is Radix's own handlers (the F8
// hotkey, the region's Tab) and the fix, never a `.focus()` from the test.

let undone = 0;

let show: ReturnType<typeof useToast>["showToast"];
let dismiss: ReturnType<typeof useToast>["dismissToast"];

function Raise({ label = "raise" }: { label?: string }) {
  const { showToast, dismissToast } = useToast();
  show = showToast;
  dismiss = dismissToast;
  return (
    <button
      type="button"
      onClick={() =>
        showToast("Task completed", "success", {
          persistent: true,
          stack: true,
          action: { label: "Undo", onClick: () => undone++ },
        })
      }
    >
      {label}
    </button>
  );
}

let panel: ModalController;
let inner: ModalController;

function Panel({ children }: { children?: ReactNode }) {
  panel = useModalController();
  return (
    <Modal modal={panel} title="Panel">
      <input aria-label="Panel field" />
      <Raise />
      {children}
    </Modal>
  );
}

function Inner() {
  inner = useModalController();
  return (
    <Modal modal={inner} title="Move">
      <input aria-label="Move field" />
    </Modal>
  );
}

function Page({ children }: { children?: ReactNode }) {
  return (
    <ToastProvider>
      <Raise label="raise on page" />
      {children}
    </ToastProvider>
  );
}

function focused(): Element | null {
  return document.activeElement;
}

function viewport(): HTMLElement {
  const list = document.querySelector<HTMLElement>('[role="region"] > ol');
  if (!list) throw new Error("no toast viewport");
  return list;
}

function button(text: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll("button")).find(
    (candidate) => candidate.textContent === text,
  );
  if (!found) throw new Error(`no button ${text}`);
  return found;
}

function field(label: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(
    `input[aria-label="${label}"]`,
  );
  if (!found) throw new Error(`no field ${label}`);
  return found;
}

function dialogOpen(title: string): boolean {
  return Array.from(document.querySelectorAll('[role="dialog"]')).some(
    (dialog) =>
      dialog.querySelector("h2")?.textContent === title &&
      dialog.getAttribute("data-state") === "open",
  );
}

function toastOnScreen(): boolean {
  return (
    document.querySelector('li[data-swipe-direction][data-state="open"]') !==
    null
  );
}

function press(key: string, init: KeyboardEventInit = {}) {
  const target = focused() ?? document.body;
  act(() => {
    fireEvent.keyDown(target, { key, code: key, ...init });
  });
}

// NOTE: Radix's own handlers wait a frame here and there (the region's FocusScope mount, the
// announcement), so each step lets the microtasks and a tick run.
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function openPanelWithToastInside() {
  render(
    <Page>
      <Panel />
    </Page>,
  );
  act(() => panel.open());
  await settle();
  act(() => field("Panel field").focus());
  act(() => button("raise").click());
  act(() => field("Panel field").focus());
  await settle();
  expect(toastOnScreen()).toBe(true);
}

afterEach(() => {
  cleanup();
  undone = 0;
});

describe("the toasts' region over an open modal, by keyboard", () => {
  test("F8 moves the focus to the region, and Tab walks the toast to its Undo", async () => {
    await openPanelWithToastInside();

    press("F8");
    expect(focused()).toBe(viewport());

    press("Tab");
    expect(focused()?.tagName).toBe("LI");
    press("Tab");
    expect(focused()).toBe(button("Undo"));
  });

  test("Enter on Undo runs it, closes the toast and gives the focus back to the dialog", async () => {
    await openPanelWithToastInside();
    press("F8");
    press("Tab");
    press("Tab");
    expect(focused()).toBe(button("Undo"));

    act(() => button("Undo").click());
    await settle();

    expect(undone).toBe(1);
    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("Escape on a toast closes it, as before (#302), and gives the focus back to the dialog, which stays open", async () => {
    await openPanelWithToastInside();
    press("F8");
    press("Tab");

    press("Escape");
    await settle();

    expect(toastOnScreen()).toBe(false);
    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("Escape on the region itself closes the newest toast, as before (#302), and gives the focus back", async () => {
    await openPanelWithToastInside();
    press("F8");
    expect(focused()).toBe(viewport());

    press("Escape");
    await settle();

    expect(toastOnScreen()).toBe(false);
    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("with two toasts, Escape on the region closes the newest and leaves the other", async () => {
    await openPanelWithToastInside();
    act(() => button("raise on page").click());
    await settle();
    expect(
      document.querySelectorAll('li[data-swipe-direction][data-state="open"]'),
    ).toHaveLength(2);
    const [older] = Array.from(
      document.querySelectorAll('li[data-swipe-direction][data-state="open"]'),
    );
    act(() => field("Panel field").focus());

    press("F8");
    press("Escape");
    await settle();

    const left = Array.from(
      document.querySelectorAll('li[data-swipe-direction][data-state="open"]'),
    );
    expect(left).toEqual([older as Element]);
    expect(focused()).toBe(field("Panel field"));
  });

  // NOTE: Codex r4 on #346: the way back is the closing toast's own business, not the list's.
  test("with the focus in one toast, another one dismissed by the mouse leaves it there", async () => {
    await openPanelWithToastInside();
    act(() => button("raise on page").click());
    await settle();
    press("F8");
    press("Tab");
    const holder = focused();
    expect(holder?.tagName).toBe("LI");
    const other = Array.from(
      document.querySelectorAll<HTMLElement>(
        'li[data-swipe-direction][data-state="open"]',
      ),
    ).find((toast) => toast !== holder);
    const dismiss = other?.querySelector<HTMLElement>(
      'button[aria-label="Dismiss"]',
    );
    if (!dismiss) throw new Error("no other toast to dismiss");

    act(() => dismiss.click());
    await settle();

    expect(
      document.querySelectorAll('li[data-swipe-direction][data-state="open"]'),
    ).toHaveLength(1);
    expect(focused()).toBe(holder);
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("with the focus on the list itself, a toast dismissed by the mouse leaves it there, even after the focus was in another toast", async () => {
    await openPanelWithToastInside();
    act(() => button("raise on page").click());
    await settle();
    press("F8");
    press("Tab");
    const visited = focused();
    expect(visited?.tagName).toBe("LI");
    press("F8");
    expect(focused()).toBe(viewport());
    const other = Array.from(
      document.querySelectorAll<HTMLElement>(
        'li[data-swipe-direction][data-state="open"]',
      ),
    ).find((toast) => toast !== visited);
    const dismiss = other?.querySelector<HTMLElement>(
      'button[aria-label="Dismiss"]',
    );
    if (!dismiss) throw new Error("no other toast to dismiss");

    act(() => dismiss.click());
    await settle();

    expect(focused()).toBe(viewport());
  });

  test("Escape twice in a row closes both toasts, not the one already leaving twice", async () => {
    await openPanelWithToastInside();
    act(() => button("raise on page").click());
    act(() => field("Panel field").focus());

    press("F8");
    press("Escape");
    press("F8");
    press("Escape");
    await settle();

    expect(toastOnScreen()).toBe(false);
    expect(focused()).toBe(field("Panel field"));
  });

  // NOTE: verifier s7 on #346: with nothing in it, the list is nowhere to go, and F8 had moved the
  // focus out of the panel onto an empty, hidden list until the next Tab.
  test("with no toast on screen, F8 leaves the focus in the dialog", async () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => field("Panel field").focus());

    press("F8");
    await settle();

    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("Shift+Tab out of the region gives the focus back to the dialog", async () => {
    await openPanelWithToastInside();
    press("F8");

    press("Tab", { shiftKey: true });

    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("Tab past the toast's last button gives the focus back to the dialog", async () => {
    await openPanelWithToastInside();
    press("F8");
    press("Tab");
    press("Tab");
    press("Tab");
    expect(focused()?.getAttribute("aria-label")).toBe("Dismiss");

    press("Tab");

    expect(focused()).toBe(field("Panel field"));
  });

  test("a toast on screen before the panel opened is reached the same way", async () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => button("raise on page").click());
    act(() => panel.open());
    await settle();
    act(() => field("Panel field").focus());

    press("F8");
    expect(focused()).toBe(viewport());
    press("Tab");
    press("Tab");
    expect(focused()).toBe(button("Undo"));

    // NOTE: the toast is older than the panel, so the panel is Radix's topmost layer here: without the
    // fix this Escape closed the panel.
    press("Escape");
    await settle();
    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
    expect(toastOnScreen()).toBe(false);
  });

  test("over a dialog stacked on the panel, the focus goes back to the dialog on top", async () => {
    render(
      <Page>
        <Panel>
          <Inner />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => button("raise").click());
    act(() => inner.open());
    await settle();
    act(() => field("Move field").focus());

    press("F8");
    expect(focused()).toBe(viewport());
    press("Tab");
    press("Tab");
    expect(focused()).toBe(button("Undo"));

    press("Escape");
    expect(focused()).toBe(field("Move field"));
    expect(dialogOpen("Move")).toBe(true);
    expect(dialogOpen("Panel")).toBe(true);
  });
});

// NOTE: Codex r5 on #346. Letting the focus through the trap is not enough if a screen reader is left
// on content the dialog hid: every place F8 and Tab land must be outside any `aria-hidden` subtree,
// the viewport's ancestors included (#320 keeps them exposed).
function hiddenFromReaders(element: Element | null): boolean {
  for (let node = element; node; node = node.parentElement) {
    if (node.getAttribute("aria-hidden") === "true") return true;
  }
  return false;
}

describe("where the keyboard lands in the toasts is exposed to screen readers", () => {
  async function walkToUndo() {
    press("F8");
    expect(focused()).toBe(viewport());
    expect(hiddenFromReaders(focused())).toBe(false);
    press("Tab");
    expect(focused()?.tagName).toBe("LI");
    expect(hiddenFromReaders(focused())).toBe(false);
    press("Tab");
    expect(focused()).toBe(button("Undo"));
    expect(hiddenFromReaders(focused())).toBe(false);
  }

  test("over the panel, with a toast raised in it", async () => {
    await openPanelWithToastInside();
    await walkToUndo();
  });

  test("over a dialog stacked on the panel, with a toast on screen before both opened", async () => {
    render(
      <Page>
        <Panel>
          <Inner />
        </Panel>
      </Page>,
    );
    act(() => button("raise on page").click());
    act(() => panel.open());
    await settle();
    act(() => inner.open());
    await settle();
    act(() => field("Move field").focus());

    await walkToUndo();
  });
});

// NOTE: Codex r2 on #346. The way back has to land somewhere that takes the focus, and a toast
// replaced in place must not take the focus down with it.
describe("the focus does not fall to <body>", () => {
  test("when the control it came from was disabled meanwhile, it lands on the dialog", async () => {
    await openPanelWithToastInside();
    press("F8");
    press("Tab");
    act(() => {
      (field("Panel field") as HTMLInputElement).disabled = true;
    });

    press("Escape");
    await settle();

    expect(toastOnScreen()).toBe(false);
    expect(focused()).not.toBe(document.body);
    expect(focused()?.closest('[role="dialog"]')).not.toBeNull();
    expect(dialogOpen("Panel")).toBe(true);
  });

  test.each([
    ["over the panel", true],
    ["with no dialog", false],
  ])(
    "when the focused toast is replaced by one with the same id (%s), it moves to the new one",
    async (_label, withPanel) => {
      render(<Page>{withPanel && <Panel />}</Page>);
      if (withPanel) {
        act(() => panel.open());
        await settle();
        act(() => field("Panel field").focus());
      }
      act(() =>
        show("Too many requests", "warning", { id: "rate", persistent: true }),
      );
      await settle();
      press("F8");
      press("Tab");
      expect(focused()?.tagName).toBe("LI");
      const before = focused();

      act(() =>
        show("Too many requests", "warning", { id: "rate", persistent: true }),
      );
      await settle();

      const open = document.querySelectorAll(
        'li[data-swipe-direction][data-state="open"]',
      );
      expect(open).toHaveLength(1);
      // NOTE: a new node: the remount is what restarts the replaced toast's timer.
      expect(open[0]).not.toBe(before as Element);
      expect(focused()).toBe(open[0] as Element);
      if (withPanel) expect(dialogOpen("Panel")).toBe(true);
    },
  );
});

describe("a toast replaced in place, with the focus elsewhere", () => {
  const rate = () =>
    act(() =>
      show("Too many requests", "warning", { id: "rate", persistent: true }),
    );

  test("leaves the focus where it is, then and on later renders", async () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => field("Panel field").focus());
    rate();
    await settle();

    rate();
    await settle();
    expect(focused()).toBe(field("Panel field"));
  });

  test("once the focus left the replacement, a later render does not pull it back", async () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => field("Panel field").focus());
    rate();
    await settle();
    press("F8");
    press("Tab");
    rate();
    await settle();
    expect(focused()?.tagName).toBe("LI");

    // NOTE: out by Shift+Tab, so the replacement stays on screen for the later render to find.
    press("Tab", { shiftKey: true });
    expect(focused()).toBe(field("Panel field"));
    // NOTE: any later render of the provider; a click by code moves no focus.
    act(() => button("raise").click());
    await settle();

    expect(focused()).toBe(field("Panel field"));
  });
});

// NOTE: Codex r3 on #346. A Radix popover is a `role="dialog"` too, not modal and with a looping
// focus scope of its own: a help popover open while a toast closed took the focus from a field, and
// as the way back it trapped Tab in its prose.
describe("a help popover open is never where the focus goes", () => {
  async function openHelp() {
    const trigger = document.querySelector<HTMLElement>(
      '[aria-label="Show help: Recurrence"]',
    );
    if (!trigger) throw new Error("no help trigger");
    act(() => fireEvent.click(trigger));
    await settle();
    expect(
      document.querySelector(
        '[data-radix-popper-content-wrapper] [role="dialog"][data-state="open"]',
      ),
    ).not.toBeNull();
  }

  function dismiss() {
    const close = document.querySelector<HTMLElement>(
      'li[data-swipe-direction][data-state="open"] button[aria-label="Dismiss"]',
    );
    if (!close) throw new Error("no Dismiss");
    act(() => close.click());
  }

  test("a toast closing while the focus is on a page field leaves it there", async () => {
    render(
      <Page>
        <input aria-label="Page field" />
        <HelpPopover content="How it works" label="Recurrence" />
      </Page>,
    );
    act(() => button("raise on page").click());
    await settle();
    // NOTE: the field first: focus moving out of an open popover would close it.
    act(() => field("Page field").focus());
    await openHelp();

    dismiss();
    await settle();

    expect(focused()).toBe(field("Page field"));
  });

  test("a toast closing while the focus is on a field of the panel leaves it there", async () => {
    render(
      <Page>
        <Panel>
          <HelpPopover content="How it works" label="Recurrence" />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => button("raise").click());
    act(() => field("Panel field").focus());
    await openHelp();

    dismiss();
    await settle();

    expect(focused()).toBe(field("Panel field"));
  });

  test("a toast closing with the focus nowhere (on <body>) moves nothing either", async () => {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => button("raise").click());
    act(() => field("Panel field").focus());
    act(() => field("Panel field").blur());
    expect(focused()).toBe(document.body);

    dismiss();
    await settle();

    expect(focused()).toBe(document.body);
  });

  // NOTE: fazer-ai/projects#394. With a HelpPopover open the dialog's trap is paused, so leaving the
  // list lands on one of Radix's focus proxies and nothing takes the focus back: the proxy must not
  // become the way back, or leaving falls to the dialog itself instead of the control the person left.
  async function helpOpenWithToast() {
    render(
      <Page>
        <Panel>
          <HelpPopover content="How it works" label="Recurrence" />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => button("raise").click());
    act(() => field("Panel field").focus());
    await openHelp();
    const before = focused();
    expect(before).not.toBeNull();
    expect(before).not.toBe(document.body);
    return before as HTMLElement;
  }

  test("with the popover open, Shift+Tab out of the list goes back to the control that had the focus", async () => {
    const before = await helpOpenWithToast();
    press("F8");
    expect(focused()?.tagName).toBe("OL");

    press("Tab", { shiftKey: true });
    await settle();

    expect(focused()).toBe(before);
  });

  test("with the popover open, Tab past the toast's last button goes back to the control that had the focus", async () => {
    const before = await helpOpenWithToast();
    press("F8");
    press("Tab");
    press("Tab");
    press("Tab");
    expect(focused()?.getAttribute("aria-label")).toBe("Dismiss");

    press("Tab");
    await settle();

    expect(focused()).toBe(before);
  });

  test("the fallback way back is the modal dialog, never the popover open in it", async () => {
    render(
      <Page>
        <Panel>
          <HelpPopover content="How it works" label="Recurrence" />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => button("raise").click());
    act(() => field("Panel field").focus());
    await openHelp();
    press("F8");
    press("Tab");
    expect(focused()?.tagName).toBe("LI");
    act(() => {
      (field("Panel field") as HTMLInputElement).disabled = true;
    });

    press("Escape");
    await settle();

    const at = focused();
    expect(at?.closest("[data-radix-popper-content-wrapper]")).toBeNull();
    expect(
      at?.closest('[role="dialog"]')?.querySelector("h2")?.textContent,
    ).toBe("Panel");
  });
});

describe("the toasts' region with no modal open, as before", () => {
  test("F8, Tab, and Escape closes the focused toast", async () => {
    render(<Page />);
    act(() => button("raise on page").click());
    await settle();

    press("F8");
    expect(focused()).toBe(viewport());
    press("Tab");
    expect(focused()?.tagName).toBe("LI");
    press("Escape");
    await settle();

    expect(toastOnScreen()).toBe(false);
    // NOTE: Codex r1 on #346: Radix hands the focus to the list as the focused toast closes; with
    // that handling taken away it fell to <body>.
    expect(focused()).toBe(viewport());
  });

  test("with another toast on screen, Escape on the focused one closes it alone and the focus stays in the list", async () => {
    render(<Page />);
    act(() => button("raise on page").click());
    act(() => button("raise on page").click());
    await settle();
    expect(
      document.querySelectorAll('li[data-swipe-direction][data-state="open"]'),
    ).toHaveLength(2);

    press("F8");
    press("Tab");
    expect(focused()?.tagName).toBe("LI");
    press("Escape");
    await settle();

    expect(
      document.querySelectorAll('li[data-swipe-direction][data-state="open"]'),
    ).toHaveLength(1);
    expect(focused()).toBe(viewport());
  });
});

// NOTE: Codex r6 on #346.
describe("over an open modal, with the focus on a toast", () => {
  async function focusRateToast() {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => field("Panel field").focus());
    act(() =>
      show("Board out of date", "warning", { id: "stale", persistent: true }),
    );
    await settle();
    press("F8");
    press("Tab");
    expect(focused()?.tagName).toBe("LI");
  }

  test("a toast the app dismisses by its id gives the focus back to the dialog", async () => {
    await focusRateToast();

    act(() => dismiss("stale"));
    await settle();

    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("two replacements in one batch move the focus to the last one", async () => {
    await focusRateToast();

    act(() => {
      show("Board out of date (2)", "warning", {
        id: "stale",
        persistent: true,
      });
      show("Board out of date (3)", "warning", {
        id: "stale",
        persistent: true,
      });
    });
    await settle();

    const open = document.querySelectorAll(
      'li[data-swipe-direction][data-state="open"]',
    );
    expect(open).toHaveLength(1);
    expect(open[0]?.textContent).toContain("(3)");
    expect(focused()).toBe(open[0] as Element);
  });

  test("a page shortcut does not answer a key pressed in the toasts", async () => {
    let captured = 0;
    function PageShortcut() {
      useShortcut("n", () => captured++);
      return null;
    }
    render(
      <Page>
        <PageShortcut />
        <Panel />
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => field("Panel field").focus());
    act(() => button("raise").click());
    await settle();
    press("F8");
    press("n");
    press("Tab");
    press("n");
    press("Tab");
    expect(focused()).toBe(button("Undo"));
    press("n");

    expect(captured).toBe(0);
    // NOTE: the toast's own keys still work there.
    press("Escape");
    await settle();
    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("with no modal open, a page shortcut answers there as before", async () => {
    let captured = 0;
    function PageShortcut() {
      useShortcut("n", () => captured++);
      return null;
    }
    render(
      <Page>
        <PageShortcut />
      </Page>,
    );
    act(() => button("raise on page").click());
    await settle();
    press("F8");
    press("n");
    expect(captured).toBe(1);
  });
});

// NOTE: Codex r7 on #346. A Radix dropdown menu (modal by default, as every menu in the app) traps
// the focus as a dialog does; the toasts are let through only a modal dialog's trap, never a menu's.
function Menu() {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger>actions</DropdownMenu.Trigger>
      <DropdownMenu.Content aria-label="actions">
        <DropdownMenu.Item>one</DropdownMenu.Item>
        <DropdownMenu.Item>two</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}

function menuOpen(): boolean {
  return document.querySelector('[role="menu"][data-state="open"]') !== null;
}

async function openMenu() {
  act(() => {
    fireEvent.keyDown(button("actions"), { key: "Enter", code: "Enter" });
  });
  await settle();
  expect(menuOpen()).toBe(true);
  expect(focused()?.closest('[role="menu"]')).not.toBeNull();
}

describe("with a dropdown menu open, the toasts keep out of its way", () => {
  test("over the panel: F8 leaves the focus in the menu, Escape closes the menu, and the toast stays", async () => {
    let captured = 0;
    function PageShortcut() {
      useShortcut("n", () => captured++);
      return null;
    }
    render(
      <Page>
        <PageShortcut />
        <Panel>
          <Menu />
        </Panel>
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => button("raise").click());
    await settle();
    await openMenu();

    press("F8");
    await settle();
    expect(focused()?.closest('[role="menu"]')).not.toBeNull();
    press("n");
    expect(captured).toBe(0);

    press("Escape");
    await settle();
    expect(menuOpen()).toBe(false);
    expect(toastOnScreen()).toBe(true);
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("with no dialog: F8 leaves the focus in the menu", async () => {
    render(
      <Page>
        <Menu />
      </Page>,
    );
    act(() => button("raise on page").click());
    await settle();
    await openMenu();

    press("F8");
    await settle();
    expect(focused()?.closest('[role="menu"]')).not.toBeNull();
  });
});

// NOTE: Codex r8 on #346. The list itself holding the focus is either Radix's handoff as a focused
// toast closes, or F8; only the first is that toast's focus to give back.
describe("with the focus on the list itself over the panel", () => {
  async function panelWithStale(alsoUndo: boolean) {
    render(
      <Page>
        <Panel />
      </Page>,
    );
    act(() => panel.open());
    await settle();
    act(() => field("Panel field").focus());
    if (alsoUndo) {
      act(() => button("raise").click());
      act(() => field("Panel field").focus());
    }
    act(() =>
      show("Board out of date", "warning", { id: "stale", persistent: true }),
    );
    await settle();
  }

  test("a dismissal that empties the list gives the focus back to the dialog", async () => {
    await panelWithStale(false);
    press("F8");
    expect(focused()).toBe(viewport());

    act(() => dismiss("stale"));
    await settle();

    expect(focused()).toBe(field("Panel field"));
    expect(dialogOpen("Panel")).toBe(true);
  });

  test("a toast visited before F8 went back to the list, dismissed with another one left, leaves the focus there", async () => {
    await panelWithStale(true);
    press("F8");
    press("Tab");
    expect(focused()?.textContent).toContain("Board out of date");
    press("F8");
    await settle();
    expect(focused()).toBe(viewport());

    act(() => dismiss("stale"));
    await settle();

    expect(focused()).toBe(viewport());
    expect(toastOnScreen()).toBe(true);
  });
});

// NOTE: Codex r10 on #346. A closed toast stays in the list for its exit animation (Radix's Presence
// waits for the animation to end, and the provider drops it 200ms later); F8 then must find nothing
// open there, as with an empty list. The style gives the two states different animations, which is
// what makes Presence keep the closed node mounted.
describe("a toast still leaving is not a toast on screen", () => {
  test("F8 over the panel during the last toast's exit leaves the focus in the dialog, then and after", async () => {
    const style = document.createElement("style");
    style.textContent =
      'li[data-state="open"] { animation-name: toast-in; } li[data-state="closed"] { animation-name: toast-out; }';
    document.head.append(style);
    try {
      render(
        <Page>
          <Panel />
        </Page>,
      );
      act(() => panel.open());
      await settle();
      act(() => field("Panel field").focus());
      act(() =>
        show("Board out of date", "warning", { id: "stale", persistent: true }),
      );
      await settle();

      act(() => dismiss("stale"));
      await settle();
      expect(toastOnScreen()).toBe(false);
      expect(
        document.querySelector('li[data-swipe-direction][data-state="closed"]'),
      ).not.toBeNull();

      press("F8");
      await settle();
      expect(focused()).toBe(field("Panel field"));

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(document.querySelector("li[data-swipe-direction]")).toBeNull();
      expect(focused()).toBe(field("Panel field"));
      expect(dialogOpen("Panel")).toBe(true);
    } finally {
      style.remove();
    }
  });
});

// NOTE: fazer-ai/projects#1522. The card that reports a problem is a dialog that is not modal: nothing
// traps the focus, so closing a toast has to put it back by itself.
describe("the toasts' region with the problem report's card open", () => {
  let captured: string[] = [];

  function Card() {
    useShortcut("n", () => captured.push("n"));
    useShortcut("v", () => captured.push("v"));
    return (
      <section role="dialog" aria-modal="false">
        <button type="button">Remove image</button>
        <textarea aria-label="What happened?" />
      </section>
    );
  }

  async function writingWithToast() {
    captured = [];
    render(
      <Page>
        <Card />
      </Page>,
    );
    act(() => button("raise on page").click());
    act(() => report().focus());
    await settle();
    expect(toastOnScreen()).toBe(true);
    press("F8");
    expect(focused()).toBe(viewport());
  }

  function report(): HTMLElement {
    const found = document.querySelector<HTMLElement>("section textarea");
    if (!found) throw new Error("no report field");
    return found;
  }

  test("with the control it came from gone, Undo gives the focus to the report's field", async () => {
    await writingWithToast();
    act(() => button("Remove image").focus());
    press("F8");
    button("Remove image").remove();
    press("Tab");
    press("Tab");
    act(() => button("Undo").click());
    await settle();
    expect(focused()).toBe(report());
  });

  test("entered from the page behind the card, the toasts give the focus back to the page", async () => {
    await writingWithToast();
    act(() => button("raise on page").focus());
    press("F8");
    expect(focused()).toBe(viewport());
    press("Escape");
    await settle();
    expect(focused()).toBe(button("raise on page"));
  });

  test("Tab past the toast's last button leaves the toasts, and is not sent back to the card", async () => {
    await writingWithToast();
    const buttons = Array.from(viewport().querySelectorAll("button"));
    act(() => buttons.at(-1)?.focus());
    const last = focused() as HTMLElement;
    let prevented = true;
    act(() => {
      prevented = !fireEvent.keyDown(last, { key: "Tab", code: "Tab" });
    });
    expect(prevented).toBe(false);
    expect(focused()).not.toBe(report());
  });

  test("Undo gives the focus back to the field being written in", async () => {
    await writingWithToast();
    press("Tab");
    press("Tab");
    expect(focused()).toBe(button("Undo"));
    act(() => button("Undo").click());
    await settle();
    expect(undone).toBe(1);
    expect(focused()).toBe(report());
  });

  test("Escape on the list closes the toast and gives the focus back to the field", async () => {
    await writingWithToast();
    press("Escape");
    await settle();
    expect(toastOnScreen()).toBe(false);
    expect(focused()).toBe(report());
  });

  test("a page shortcut does not answer in the toasts, and answers on the page's body", async () => {
    await writingWithToast();
    press("n");
    press("v");
    expect(captured).toEqual([]);
    act(() => (focused() as HTMLElement).blur());
    expect(focused()).toBe(document.body);
    press("n");
    press("v");
    expect(captured).toEqual(["n", "v"]);
  });
});
