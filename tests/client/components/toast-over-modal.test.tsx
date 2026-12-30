/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { MemoryRouter } from "react-router";
import type { PickerOption } from "@/client/components/tasks/PickerPopover";
import { reactI18nextMock } from "@/tests/utils/fake-t";
import { stubModule } from "@/tests/utils/stub-module";
import { installFakeApi } from "../utils/fakeApi";

await stubModule("react-i18next", reactI18nextMock());

const { HelpPopover } = await import("@/client/components/HelpPopover");
const { Modal, useModalController, useUnsavedChanges } = await import(
  "@/client/components/Modal"
);
const { usePortalContainer } = await import(
  "@/client/components/PortalContainer"
);
const RadixPopover = await import("@/client/components/RadixPopover");
const { ToastProvider, useToast } = await import("@/client/components/Toast");
const { Tooltip } = await import("@/client/components/Tooltip");
const { AttachmentViewerProvider } = await import(
  "@/client/components/tasks/AttachmentViewer"
);
const { PickerPopover } = await import(
  "@/client/components/tasks/PickerPopover"
);
const { SetDateButton } = await import(
  "@/client/components/tasks/SetDateButton"
);
const { TaskAttachments } = await import(
  "@/client/components/tasks/TaskAttachments"
);
const { CAPTURES_ESCAPE_ATTR } = await import("@/client/lib/keyboard");

// NOTE: fazer-ai/projects#302. A Radix toast is a DismissableLayer, and Radix hands Escape to the
// topmost layer only: a toast raised while a modal is open became that layer and took the modal's
// first Escape, closing itself and leaving the modal open. These tests raise the toast AFTER the
// modal opened, which is the case that broke; a toast on screen before the modal is an older layer
// and never interfered.

function Raise() {
  const { showToast } = useToast();
  return (
    <button type="button" onClick={() => showToast("Too many requests")}>
      raise
    </button>
  );
}

function OpenModal({
  title = "Panel",
  closeDisabled,
  children,
}: {
  title?: string;
  closeDisabled?: boolean;
  children?: ReactNode;
}) {
  const modal = useModalController();
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    modal.open();
  }, [modal]);
  return (
    <Modal modal={modal} title={title} closeDisabled={closeDisabled}>
      <input aria-label={`${title} field`} />
      <Raise />
      {children}
    </Modal>
  );
}

function dialogTitled(title: string): HTMLElement | undefined {
  return Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"]'),
  ).find((dialog) => dialog.querySelector("h2")?.textContent === title);
}

function toast(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    'li[data-swipe-direction][data-state="open"]',
  );
}

// NOTE: by the DOM, not by role: a dialog under another one is `aria-hidden`.
function raise() {
  const button = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button'),
  ).find((candidate) => candidate.textContent === "raise");
  if (!button) throw new Error("no raise button inside a dialog");
  act(() => button.click());
  expect(toast()).not.toBeNull();
}

// NOTE: opened after the modal, as a person would. A menu mounted with the modal registers its layer
// first and leaves the dialog on top. `role` overrides the menu's own, to stand for a floating layer
// that is no menu, listbox or dialog.
function Menu({ role }: { role?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        open menu
      </button>
      <DropdownMenu.Root open={open} onOpenChange={setOpen} modal={false}>
        <DropdownMenu.Trigger>menu</DropdownMenu.Trigger>
        <DropdownMenu.Content {...(role ? { role } : {})} aria-label="actions">
          <DropdownMenu.Item>one</DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Root>
    </>
  );
}

function openMenu() {
  act(() => {
    Array.from(document.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent === "open menu")
      ?.click();
  });
  expect(document.querySelector('[aria-label="actions"]')).not.toBeNull();
}

afterEach(() => cleanup());

describe("a toast raised over an open modal", () => {
  test("Escape from a control inside the modal closes the modal, not the toast", () => {
    render(
      <ToastProvider>
        <OpenModal />
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("Panel field"), { key: "Escape" });

    expect(dialogTitled("Panel")).toBeUndefined();
    expect(toast()).not.toBeNull();
  });

  test("Escape from inside the toast still closes the toast and leaves the modal", () => {
    render(
      <ToastProvider>
        <OpenModal />
      </ToastProvider>,
    );
    raise();

    const dismiss = toast()?.querySelector('button[aria-label="Dismiss"]');
    if (!dismiss) throw new Error("the toast has no Dismiss button");
    fireEvent.keyDown(dismiss, { key: "Escape" });

    expect(toast()).toBeNull();
    expect(dialogTitled("Panel")).toBeDefined();
  });

  test("with no modal open, Escape still closes the toast", () => {
    render(
      <ToastProvider>
        <Raise />
      </ToastProvider>,
    );
    act(() => screen.getByRole("button", { name: "raise" }).click());
    expect(toast()).not.toBeNull();

    fireEvent.keyDown(document.body, { key: "Escape" });

    expect(toast()).toBeNull();
  });

  test("the toast raised over the modal keeps the mouse", () => {
    render(
      <ToastProvider>
        <OpenModal />
      </ToastProvider>,
    );
    raise();

    expect(document.body.style.pointerEvents).toBe("none");
    expect(toast()?.style.pointerEvents).toBe("auto");
  });

  test("a nested modal takes the Escape alone and its parent stays open", () => {
    render(
      <ToastProvider>
        <OpenModal>
          <OpenModal title="Inner" />
        </OpenModal>
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("Inner field"), { key: "Escape" });

    expect(dialogTitled("Inner")).toBeUndefined();
    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).not.toBeNull();
  });

  test("an element inside the modal that owns Escape keeps the modal open", () => {
    render(
      <ToastProvider>
        <OpenModal>
          <div {...{ [CAPTURES_ESCAPE_ATTR]: "true" }}>
            <input aria-label="owner" />
          </div>
        </OpenModal>
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("owner"), { key: "Escape" });

    expect(dialogTitled("Panel")).toBeDefined();
  });

  test("a dirty modal asks first, and Escape in the confirmation keeps editing", () => {
    function Dirty() {
      useUnsavedChanges(true);
      return null;
    }
    render(
      <ToastProvider>
        <OpenModal>
          <Dirty />
        </OpenModal>
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("Panel field"), { key: "Escape" });
    expect(dialogTitled("Discard changes?")).toBeDefined();
    expect(dialogTitled("Panel")).toBeDefined();

    // NOTE: a second toast, raised after the confirmation opened, sits above it too.
    raise();
    fireEvent.keyDown(screen.getByRole("button", { name: "Keep editing" }), {
      key: "Escape",
    });

    expect(dialogTitled("Discard changes?")).toBeUndefined();
    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).not.toBeNull();
  });

  test("a modal whose close is disabled stays open, and so does the toast", () => {
    render(
      <ToastProvider>
        <OpenModal closeDisabled />
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("Panel field"), { key: "Escape" });

    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).not.toBeNull();
  });

  // NOTE: only a dialog that takes the key back gets it. Any other one leaves Escape with the toast,
  // as before.
  test("a dialog that does not take Escape back leaves it with the toast", () => {
    render(
      <ToastProvider>
        <Dialog.Root defaultOpen>
          <Dialog.Portal>
            <Dialog.Content aria-describedby={undefined}>
              <Dialog.Title>Plain</Dialog.Title>
              <input aria-label="Plain field" />
              <Raise />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("Plain field"), { key: "Escape" });

    expect(toast()).toBeNull();
    expect(dialogTitled("Plain")).toBeDefined();
  });

  // NOTE: a Radix select laid out over its trigger (`position="item-aligned"`) is a listbox with no
  // popper wrapper around it; the role alone makes it an Escape owner.
  test("Escape in a listbox inside the modal does not close the modal", () => {
    render(
      <ToastProvider>
        <OpenModal>
          <div role="listbox" aria-label="choices">
            <div role="option" aria-selected="false" tabIndex={0}>
              first
            </div>
          </div>
        </OpenModal>
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByRole("option", { name: "first" }), {
      key: "Escape",
    });

    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).toBeNull();
  });

  // NOTE: fazer-ai/projects#309 review. A menu open inside the modal is a layer of its own between
  // the focus and the modal: the toast raised after it keeps the key, as before, and the modal
  // behind the menu does not close.
  for (const [what, role] of [
    ["a menu", undefined],
    ["a floating layer with no overlay role", "group"],
  ] as const) {
    test(`Escape in ${what} opened inside the modal does not close the modal`, () => {
      render(
        <ToastProvider>
          <OpenModal>
            <Menu role={role} />
          </OpenModal>
        </ToastProvider>,
      );
      openMenu();
      raise();

      const item = document.querySelector(
        '[aria-label="actions"] [role="menuitem"]',
      );
      if (!item) throw new Error("the menu has no item");
      fireEvent.keyDown(item, { key: "Escape" });

      expect(dialogTitled("Panel")).toBeDefined();
      expect(toast()).toBeNull();
    });
  }
});

describe("Escape inside a modal with no toast", () => {
  // NOTE: the modal's fallback runs only for an Escape a toast passed to it. A menu open inside the
  // modal takes the key from Radix and closes alone.
  test("a menu inside the modal closes and the modal stays", () => {
    render(
      <ToastProvider>
        <OpenModal>
          <Menu />
        </OpenModal>
      </ToastProvider>,
    );
    openMenu();

    fireEvent.keyDown(screen.getByRole("menuitem", { name: "one" }), {
      key: "Escape",
    });

    expect(screen.queryByRole("menu")).toBeNull();
    expect(dialogTitled("Panel")).toBeDefined();
  });
});

// NOTE: the review on #309, round 2. Every kind of floating layer the app opens inside a dialog, as
// the real component, with a toast raised after it opened. A layer stacked above the dialog decides
// whatever the focus does: the help popover and the tooltip keep the focus on their trigger, which
// sits in the dialog itself, and the dialog behind them must not close. A popover takes the key back
// from the toast and closes (fazer-ai/projects#1366). A tooltip does not, and the toast keeps it, as
// it did before #302. The mention list, the other Escape owner a dialog can hold, is not a Radix
// layer; its case is in MarkdownEditor.test.tsx. Dropdown menus are covered above (`Menu`) and the
// project menu in the mobile drawer in ProjectTree.test.tsx.
const OPTIONS: PickerOption[] = Array.from({ length: 3 }, (_, index) => ({
  id: String(index + 1),
  label: `label ${index + 1}`,
}));

const LAYERS: {
  name: string;
  popover: boolean;
  content: ReactNode;
  open: () => Promise<Element> | Element;
}[] = [
  {
    name: "the help popover, focus left on its trigger",
    popover: true,
    content: <HelpPopover content="How it works" label="Recurrence" />,
    open: async () => {
      const trigger = screen.getByRole("button", {
        name: "Show help: Recurrence",
      });
      fireEvent.click(trigger);
      await screen.findByText("How it works");
      act(() => trigger.focus());
      return trigger;
    },
  },
  {
    name: "a tooltip, focus on the control it names",
    popover: false,
    content: (
      <Tooltip content="Archive the task">
        <button type="button">archive</button>
      </Tooltip>
    ),
    open: async () => {
      const trigger = screen.getByRole("button", { name: "archive" });
      act(() => trigger.focus());
      fireEvent.focus(trigger);
      await screen.findAllByText("Archive the task");
      return trigger;
    },
  },
  {
    name: "the label picker, focus in its search field",
    popover: true,
    content: (
      <PickerPopover
        title="Labels"
        trigger={<button type="button">Add</button>}
        selectedIds={new Set()}
        load={async () => OPTIONS}
        onToggle={async () => {}}
        revealLoadingAfterMs={0}
      />
    ),
    open: async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      return await screen.findByRole("combobox", { name: "Labels" });
    },
  },
  {
    name: "the date picker, focus left on its trigger",
    popover: true,
    content: <SetDateButton taskTitle="Report" onPick={() => {}} />,
    open: async () => {
      const trigger = screen.getByRole("button", {
        name: "Set a date for Report",
      });
      fireEvent.click(trigger);
      await screen.findByRole("dialog", { name: "Due date" });
      act(() => trigger.focus());
      return trigger;
    },
  },
];

describe("a floating layer open inside the modal, a toast raised after it", () => {
  for (const layer of LAYERS) {
    const closes = layer.popover
      ? "closes it alone, and the next one the modal"
      : "closes the toast and not the modal";
    test(`Escape with ${layer.name} ${closes}`, async () => {
      render(
        <TooltipPrimitive.Provider delayDuration={0}>
          <ToastProvider>
            <OpenModal>{layer.content}</OpenModal>
          </ToastProvider>
        </TooltipPrimitive.Provider>,
      );
      const target = await layer.open();
      const open = () =>
        dialogTitled("Panel")?.querySelector(
          "[data-radix-popper-content-wrapper]",
        );
      expect(open()).not.toBeNull();
      raise();

      fireEvent.keyDown(target, { key: "Escape" });

      expect(dialogTitled("Panel")).toBeDefined();
      if (!layer.popover) {
        expect(toast()).toBeNull();
        return;
      }
      expect(open()).toBeNull();
      expect(toast()).not.toBeNull();

      fireEvent.keyDown(screen.getByLabelText("Panel field"), {
        key: "Escape",
      });
      expect(dialogTitled("Panel")).toBeUndefined();
      expect(toast()).not.toBeNull();
    });
  }

  function LabelPicker() {
    return (
      <PickerPopover
        title="Labels"
        trigger={<button type="button">Add</button>}
        selectedIds={new Set()}
        load={async () => OPTIONS}
        onToggle={async () => {}}
        revealLoadingAfterMs={0}
      />
    );
  }

  test("Escape from an option of the picker's list closes the picker", async () => {
    render(
      <ToastProvider>
        <OpenModal>
          <LabelPicker />
        </OpenModal>
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    const option = await screen.findByRole("option", { name: "label 1" });
    raise();

    fireEvent.keyDown(option, { key: "Escape" });

    expect(screen.queryByRole("combobox")).toBeNull();
    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).not.toBeNull();
  });

  test("Escape in the toast closes the toast and leaves the picker", async () => {
    render(
      <ToastProvider>
        <OpenModal>
          <LabelPicker />
        </OpenModal>
      </ToastProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByRole("combobox");
    raise();
    const dismiss = toast()?.querySelector('button[aria-label="Dismiss"]');
    if (!dismiss) throw new Error("the toast has no Dismiss button");

    fireEvent.keyDown(dismiss, { key: "Escape" });

    expect(toast()).toBeNull();
    expect(screen.getByRole("combobox")).toBeInTheDocument();
  });

  for (const from of ["its search field", "<body>"]) {
    test(`with no modal, Escape from ${from} closes the picker and leaves the toast`, async () => {
      render(
        <ToastProvider>
          <Raise />
          <LabelPicker />
        </ToastProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      const field = await screen.findByRole("combobox");
      act(() => screen.getByText("raise").click());
      expect(toast()).not.toBeNull();

      fireEvent.keyDown(from === "<body>" ? document.body : field, {
        key: "Escape",
      });

      expect(screen.queryByRole("combobox")).toBeNull();
      expect(toast()).not.toBeNull();
    });
  }

  test("with a popover open from inside another, Escape closes the newest first", () => {
    function Box({ name, children }: { name: string; children?: ReactNode }) {
      const container = usePortalContainer();
      return (
        <RadixPopover.Root>
          <RadixPopover.Trigger>{`open ${name}`}</RadixPopover.Trigger>
          <RadixPopover.Portal container={container}>
            <RadixPopover.Content>
              <p>{name}</p>
              {children}
            </RadixPopover.Content>
          </RadixPopover.Portal>
        </RadixPopover.Root>
      );
    }
    render(
      <ToastProvider>
        <OpenModal>
          <Box name="older">
            <Box name="newer" />
          </Box>
        </OpenModal>
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText("open older"));
    fireEvent.click(screen.getByText("open newer"));
    raise();
    expect(screen.queryByText("older")).not.toBeNull();
    expect(screen.queryByText("newer")).not.toBeNull();

    fireEvent.keyDown(screen.getByLabelText("Panel field"), { key: "Escape" });
    expect(screen.queryByText("newer")).toBeNull();
    expect(screen.queryByText("older")).not.toBeNull();

    fireEvent.keyDown(screen.getByLabelText("Panel field"), { key: "Escape" });
    expect(screen.queryByText("older")).toBeNull();
    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).not.toBeNull();
  });

  // NOTE: the search popover keeps its own rule: Escape closes its results first.
  test("a popover that keeps an Escape for itself stays open, and so does the toast", () => {
    let keeps = true;
    render(
      <ToastProvider>
        <Raise />
        <RadixPopover.Root defaultOpen>
          <RadixPopover.Trigger>search</RadixPopover.Trigger>
          <RadixPopover.Content
            onEscapeKeyDown={(event) => {
              if (keeps) event.preventDefault();
            }}
          >
            <input aria-label="search field" />
          </RadixPopover.Content>
        </RadixPopover.Root>
      </ToastProvider>,
    );
    act(() => screen.getByText("raise").click());

    fireEvent.keyDown(screen.getByLabelText("search field"), { key: "Escape" });
    expect(screen.queryByLabelText("search field")).not.toBeNull();
    expect(toast()).not.toBeNull();

    keeps = false;
    fireEvent.keyDown(screen.getByLabelText("search field"), { key: "Escape" });
    expect(screen.queryByLabelText("search field")).toBeNull();
    expect(toast()).not.toBeNull();
  });
});

// NOTE: what counts as a layer above the modal, pinned on bare markup since happy-dom never runs
// Radix's exit animation: a layer on its way out (`data-state="closed"`) no longer counts, and a
// layer outside this modal's content is no layer of this modal.
describe("which floating layers hold the Escape back from the modal", () => {
  test("a layer leaving on its exit animation does not", () => {
    render(
      <ToastProvider>
        <OpenModal>
          <div data-radix-popper-content-wrapper="">
            <div data-state="closed">leaving</div>
          </div>
        </OpenModal>
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("Panel field"), { key: "Escape" });

    expect(dialogTitled("Panel")).toBeUndefined();
    expect(toast()).not.toBeNull();
  });

  test("an open layer outside the modal's content does not", () => {
    render(
      <ToastProvider>
        <div data-radix-popper-content-wrapper="">
          <div data-state="open">elsewhere</div>
        </div>
        <OpenModal />
      </ToastProvider>,
    );
    raise();

    fireEvent.keyDown(screen.getByLabelText("Panel field"), { key: "Escape" });

    expect(dialogTitled("Panel")).toBeUndefined();
    expect(toast()).not.toBeNull();
  });
});

// NOTE: the verifier on #309. Focus falls to <body> when whatever held it unmounts (closing the
// attachment viewer inside the task panel does that), and an Escape from there reached no dialog:
// with the toast on top, the panel stayed open. With the focus outside every layer the topmost open
// dialog takes the key, under the same rule as any other.
describe("Escape with the focus on <body> and a toast raised over the modal", () => {
  function pressOnBody() {
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document.body, { key: "Escape" });
  }

  test("closes the modal and leaves the toast", () => {
    render(
      <ToastProvider>
        <OpenModal />
      </ToastProvider>,
    );
    raise();

    pressOnBody();

    expect(dialogTitled("Panel")).toBeUndefined();
    expect(toast()).not.toBeNull();
  });

  test("closes only the topmost of two nested modals", () => {
    render(
      <ToastProvider>
        <OpenModal>
          <OpenModal title="Inner" />
        </OpenModal>
      </ToastProvider>,
    );
    raise();

    pressOnBody();

    expect(dialogTitled("Inner")).toBeUndefined();
    expect(dialogTitled("Panel")).toBeDefined();
  });

  test("leaves the modal when a dialog that does not take the key back is above it", () => {
    function PlainAbove() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            open plain
          </button>
          <Dialog.Root open={open} onOpenChange={setOpen}>
            <Dialog.Portal>
              <Dialog.Content aria-describedby={undefined}>
                <Dialog.Title>Plain</Dialog.Title>
              </Dialog.Content>
            </Dialog.Portal>
          </Dialog.Root>
        </>
      );
    }
    render(
      <ToastProvider>
        <OpenModal>
          <PlainAbove />
        </OpenModal>
      </ToastProvider>,
    );
    act(() => screen.getByRole("button", { name: "open plain" }).click());
    expect(dialogTitled("Plain")).toBeDefined();
    raise();

    pressOnBody();

    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).toBeNull();
  });

  test("closes a popover open inside the modal and leaves the modal and the toast", async () => {
    render(
      <ToastProvider>
        <OpenModal>
          <HelpPopover content="How it works" label="Recurrence" />
        </OpenModal>
      </ToastProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Show help: Recurrence" }),
    );
    await screen.findByText("How it works");
    raise();

    pressOnBody();

    expect(screen.queryByText("How it works")).toBeNull();
    expect(dialogTitled("Panel")).toBeDefined();
    expect(toast()).not.toBeNull();
  });

  test("skips a dialog leaving on its exit animation above the modal", () => {
    render(
      <ToastProvider>
        <OpenModal />
      </ToastProvider>,
    );
    raise();
    // NOTE: Radix keeps a closing dialog in the DOM, `data-state="closed"`, until its animation ends.
    const leaving = document.createElement("div");
    leaving.setAttribute("role", "dialog");
    leaving.setAttribute("data-state", "closed");
    document.body.append(leaving);

    try {
      pressOnBody();
    } finally {
      leaving.remove();
    }

    expect(dialogTitled("Panel")).toBeUndefined();
  });

  test("runs the modal's current rules, not the ones it mounted with", () => {
    const { rerender } = render(
      <ToastProvider>
        <OpenModal closeDisabled />
      </ToastProvider>,
    );
    raise();
    pressOnBody();
    expect(dialogTitled("Panel")).toBeDefined();

    rerender(
      <ToastProvider>
        <OpenModal closeDisabled={false} />
      </ToastProvider>,
    );
    pressOnBody();

    expect(dialogTitled("Panel")).toBeUndefined();
  });

  test("with the focus in the toasts' region, Escape is still the toast's", () => {
    render(
      <ToastProvider>
        <OpenModal />
      </ToastProvider>,
    );
    raise();
    const region = toast()?.closest("ol")?.parentElement;
    if (!region) throw new Error("no toast region");

    fireEvent.keyDown(region, { key: "Escape" });

    expect(toast()).toBeNull();
    expect(dialogTitled("Panel")).toBeDefined();
  });
});

// NOTE: the attachment viewer is a modal over the task panel, itself a modal. A toast raised while
// the viewer is open sits above both; Escape from a viewer control closes the viewer alone, and the
// panel and the toast stay.
describe("the attachment viewer over the task panel, a toast raised after it", () => {
  type HappyDomWindow = Window & { happyDOM: { setURL(url: string): void } };
  const happyDom = () => (window as unknown as HappyDomWindow).happyDOM;

  test("Escape from the wrap toggle closes the viewer only", async () => {
    happyDom().setURL("http://localhost:3000/");
    const file = {
      id: "28",
      taskId: "1",
      commentId: null,
      fileName: "notas.txt",
      contentType: "text/plain",
      size: 11,
      sha256: null,
      status: "READY",
      uploadedBy: {
        id: "1",
        handle: "gabriel",
        name: "Gabriel",
        kind: "HUMAN",
      },
      url: "/api/v1/attachments/28/content",
      preview: false,
      previewKind: "text",
      createdAt: "2026-10-08T12:00:00.000Z",
    };
    const api = installFakeApi({
      "GET /api/v1/attachments/limits": () => ({
        configured: true,
        maxBytes: 25 * 1024 * 1024,
        inlineMaxBytes: 5 * 1024 * 1024,
        urlTtlSeconds: 300,
      }),
      "GET /api/v1/tasks/:id/attachments": () => ({ data: [file] }),
      "GET /api/v1/attachments/:id/text": () =>
        new Response("uma linha\n", {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "x-attachment-size": "10",
            "x-attachment-shown": "10",
            "x-attachment-truncated": "0",
          },
        }),
    });
    try {
      render(
        <MemoryRouter>
          <ToastProvider>
            <TooltipPrimitive.Provider>
              <OpenModal>
                <AttachmentViewerProvider>
                  <TaskAttachments taskId="1" />
                </AttachmentViewerProvider>
              </OpenModal>
            </TooltipPrimitive.Provider>
          </ToastProvider>
        </MemoryRouter>,
      );
      await act(async () => {});
      const panel = dialogTitled("Panel");
      if (!panel) throw new Error("no panel");
      fireEvent.click(
        await within(panel).findByRole("button", {
          name: /(Open|Abrir) notas\.txt/,
        }),
      );
      const viewer = await waitFor(() => {
        const found = Array.from(
          document.querySelectorAll<HTMLElement>('[role="dialog"]'),
        ).find((dialog) => dialog !== panel && !panel.contains(dialog));
        if (!found) throw new Error("no viewer yet");
        return found;
      });
      const wrap = await within(viewer).findByRole("button", {
        name: /Wrap lines|Quebrar linhas/,
      });
      raise();
      act(() => wrap.focus());

      fireEvent.keyDown(wrap, { key: "Escape" });

      expect(document.contains(viewer)).toBe(false);
      expect(dialogTitled("Panel")).toBeDefined();
      expect(toast()).not.toBeNull();
    } finally {
      api.restore();
      happyDom().setURL("about:blank");
    }
  });
});

// NOTE: fazer-ai/projects#320. A modal Radix dialog marks everything outside its content
// `aria-hidden` (`hideOthers`), and the toasts' region is outside every dialog: a toast on screen
// over a modal was out of the accessibility tree, so a screen reader could neither find it nor
// reach its action. Queried by role here, which skips what is under `aria-hidden`.
describe("a toast over an open modal, for a screen reader", () => {
  function exposedToast(message: string) {
    const region = screen.getByRole("region", { name: /Notifications/ });
    return within(region).getByText(message);
  }

  function Page({ children }: { children?: ReactNode }) {
    return (
      <ToastProvider>
        <p>Page behind</p>
        <Raise />
        {children}
      </ToastProvider>
    );
  }

  test("a toast raised over the modal is in the accessibility tree", () => {
    render(
      <Page>
        <OpenModal />
      </Page>,
    );
    raise();

    expect(exposedToast("Too many requests")).toBeDefined();
    expect(
      within(screen.getByRole("region", { name: /Notifications/ })).getByRole(
        "button",
        { name: "Dismiss" },
      ),
    ).toBeDefined();
  });

  test("a toast on screen before the modal opened stays in it", () => {
    function OpenLater() {
      const modal = useModalController();
      return (
        <>
          <button type="button" onClick={() => modal.open()}>
            open panel
          </button>
          <Modal modal={modal} title="Panel">
            <input aria-label="Panel field" />
          </Modal>
        </>
      );
    }
    render(
      <Page>
        <OpenLater />
      </Page>,
    );
    act(() => screen.getByRole("button", { name: "raise" }).click());
    expect(toast()).not.toBeNull();
    act(() => screen.getByRole("button", { name: "open panel" }).click());
    expect(dialogTitled("Panel")).toBeDefined();

    expect(exposedToast("Too many requests")).toBeDefined();
  });

  test("a toast raised over a nested modal is in it too", () => {
    render(
      <Page>
        <OpenModal>
          <OpenModal title="Inner" />
        </OpenModal>
      </Page>,
    );
    raise();

    expect(exposedToast("Too many requests")).toBeDefined();
  });

  test("the page behind the modal is still hidden", () => {
    render(
      <Page>
        <OpenModal />
      </Page>,
    );
    raise();

    expect(
      screen.getByText("Page behind").closest('[aria-hidden="true"]'),
    ).not.toBeNull();
    expect(screen.getAllByRole("button", { name: "raise" })).toHaveLength(1);
  });

  test("the message is announced once, not twice", async () => {
    render(
      <Page>
        <OpenModal />
      </Page>,
    );
    raise();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    const heard = [
      ...document.querySelectorAll(
        '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"]',
      ),
    ]
      .filter((element) => !element.closest('[aria-hidden="true"]'))
      .filter((element) =>
        (element.textContent ?? "").includes("Too many requests"),
      );
    expect(heard).toHaveLength(1);
  });
});
