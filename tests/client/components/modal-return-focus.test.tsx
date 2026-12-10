/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ReactNode, useState } from "react";
import type { ConfirmPayload } from "@/client/components/ConfirmDialog";
import { ConfirmDialog } from "@/client/components/ConfirmDialog";
import {
  Modal,
  type ModalController,
  useModalController,
  useUnsavedChanges,
} from "@/client/components/Modal";

// NOTE: fazer-ai/projects#314. Every <Modal> is opened by code (no Radix Trigger), and Radix only
// returns focus to a Trigger, so closing one dropped focus on <body>. These open each dialog the
// way the app does, from a control that has focus, and read where focus is after it closes.

afterEach(() => cleanup());

const press = (element: HTMLElement) => {
  element.focus();
  fireEvent.click(element);
};

// NOTE: Radix returns focus from FocusScope's unmount, a `setTimeout(0)` after the content left.
const settle = () => act(async () => new Promise((r) => setTimeout(r, 5)));

function Shell({ children }: { children: ReactNode }) {
  return (
    <main id="main-content" tabIndex={-1}>
      {children}
    </main>
  );
}

function Opened({ label = "Open" }: { label?: string }) {
  const modal = useModalController();
  return (
    <>
      <button type="button" onClick={() => modal.open()}>
        {label}
      </button>
      <Modal modal={modal} title="Dialog">
        <input aria-label="Inside" />
      </Modal>
    </>
  );
}

describe("Modal returns focus to what opened it", () => {
  test("Escape puts focus back on the opener", async () => {
    render(
      <Shell>
        <Opened />
      </Shell>,
    );
    const opener = screen.getByRole("button", { name: "Open" });
    press(opener);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(dialog.contains(document.activeElement)).toBe(true),
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(opener);
  });

  test("the header's X puts focus back on the opener", async () => {
    render(
      <Shell>
        <Opened />
      </Shell>,
    );
    const opener = screen.getByRole("button", { name: "Open" });
    press(opener);
    const dialog = await screen.findByRole("dialog");
    press(within(dialog).getByRole("button", { name: /Close|Fechar/ }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(opener);
  });

  test("a nested Modal returns to its opener inside the outer one, which stays open", async () => {
    function Outer() {
      const outer = useModalController();
      const inner = useModalController();
      return (
        <>
          <button type="button" onClick={() => outer.open()}>
            Open panel
          </button>
          <Modal modal={outer} title="Panel" variant="side">
            <button type="button" onClick={() => inner.open()}>
              Move
            </button>
            <Modal modal={inner} title="Move task">
              <input aria-label="Project" />
            </Modal>
          </Modal>
        </>
      );
    }
    render(
      <Shell>
        <Outer />
      </Shell>,
    );
    press(screen.getByRole("button", { name: "Open panel" }));
    const panel = await screen.findByRole("dialog", { name: "Panel" });
    const move = within(panel).getByRole("button", { name: "Move" });
    press(move);
    const inner = await screen.findByRole("dialog", { name: "Move task" });
    fireEvent.keyDown(inner, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Move task" })).toBeNull(),
    );
    await settle();
    expect(screen.getByRole("dialog", { name: "Panel" })).toBe(panel);
    expect(document.activeElement).toBe(move);
  });

  test("an opener removed while the dialog was open hands focus to the dialog it lived in, the topmost still open", async () => {
    function Outer() {
      const base = useModalController();
      const outer = useModalController();
      const inner = useModalController();
      const [shown, setShown] = useState(true);
      return (
        <>
          <button type="button" onClick={() => base.open()}>
            Open settings
          </button>
          {/* NOTE: a dialog open below the panel, so "the dialog it lived in" is not just any open one. */}
          <Modal modal={base} title="Settings">
            <button type="button" onClick={() => outer.open()}>
              Open panel
            </button>
            <Modal modal={outer} title="Panel" variant="side">
              {shown && (
                <button type="button" onClick={() => inner.open()}>
                  Row
                </button>
              )}
              <Modal modal={inner} title="Viewer">
                <button type="button" onClick={() => setShown(false)}>
                  Remove the row
                </button>
              </Modal>
            </Modal>
          </Modal>
        </>
      );
    }
    render(
      <Shell>
        <Outer />
      </Shell>,
    );
    press(screen.getByRole("button", { name: "Open settings" }));
    const settings = await screen.findByRole("dialog", { name: "Settings" });
    press(within(settings).getByRole("button", { name: "Open panel" }));
    const panel = await screen.findByRole("dialog", { name: "Panel" });
    press(within(panel).getByRole("button", { name: "Row" }));
    const viewer = await screen.findByRole("dialog", { name: "Viewer" });
    fireEvent.click(
      within(viewer).getByRole("button", { name: "Remove the row" }),
    );
    expect(screen.queryByRole("button", { name: "Row" })).toBeNull();
    fireEvent.keyDown(viewer, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Viewer" })).toBeNull(),
    );
    await settle();
    expect(document.activeElement).toBe(panel);
  });

  test("a dialog opened with nothing focused (a deep link) closes onto the page's main region, never body", async () => {
    let modal: ModalController | null = null;
    function Page() {
      const controller = useModalController();
      modal = controller;
      return (
        <Modal modal={controller} title="Dialog">
          <input aria-label="Inside" />
        </Modal>
      );
    }
    render(
      <Shell>
        <Page />
      </Shell>,
    );
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    act(() => modal?.open());
    const dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(
      document.getElementById("main-content"),
    );
  });

  test("an opener removed with nothing open around it hands focus to the page's main region, never body", async () => {
    function Page() {
      const modal = useModalController();
      const [shown, setShown] = useState(true);
      return (
        <>
          {shown && (
            <button type="button" onClick={() => modal.open()}>
              Open
            </button>
          )}
          <Modal modal={modal} title="Dialog">
            <button type="button" onClick={() => setShown(false)}>
              Remove the opener
            </button>
          </Modal>
        </>
      );
    }
    render(
      <Shell>
        <Page />
      </Shell>,
    );
    press(screen.getByRole("button", { name: "Open" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Remove the opener" }),
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(
      document.getElementById("main-content"),
    );
  });

  test("a dialog opened from a menu item returns to the menu's trigger, since the item left with its menu", async () => {
    function Row() {
      const confirm = useModalController<ConfirmPayload>();
      return (
        <>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger>Actions</DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content>
                <DropdownMenu.Item
                  onSelect={() =>
                    confirm.open({
                      title: "Delete this task?",
                      message: "It goes to the trash.",
                      danger: true,
                      onConfirm: () => {},
                    })
                  }
                >
                  Delete
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
          <ConfirmDialog modal={confirm} />
        </>
      );
    }
    render(
      <Shell>
        <Row />
      </Shell>,
    );
    const trigger = screen.getByRole("button", { name: "Actions" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const item = await screen.findByRole("menuitem", { name: "Delete" });
    item.focus();
    fireEvent.click(item);
    const dialog = await screen.findByRole("dialog");
    await settle();
    fireEvent.click(
      within(dialog).getByRole("button", { name: /^(Cancel|Cancelar)$/ }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(trigger);
  });

  test("Keep editing on the discard confirmation returns to the field it interrupted", async () => {
    function Dirty() {
      useUnsavedChanges(true);
      return <input aria-label="Title" />;
    }
    function Page() {
      const modal = useModalController();
      return (
        <>
          <button type="button" onClick={() => modal.open()}>
            Open
          </button>
          <Modal modal={modal} title="Edit">
            <Dirty />
          </Modal>
        </>
      );
    }
    render(
      <Shell>
        <Page />
      </Shell>,
    );
    press(screen.getByRole("button", { name: "Open" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit" });
    const field = within(dialog).getByRole("textbox", { name: "Title" });
    field.focus();
    fireEvent.keyDown(field, { key: "Escape" });
    const discard = await screen.findByRole("dialog", {
      name: /Discard changes|Descartar alterações/,
    });
    fireEvent.click(
      within(discard).getByRole("button", {
        name: /Keep editing|Continuar editando/,
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", {
          name: /Discard changes|Descartar alterações/,
        }),
      ).toBeNull(),
    );
    await settle();
    expect(document.activeElement).toBe(field);
  });

  test("an opener that can no longer take focus (disabled while the dialog was open) is skipped for the page's main region", async () => {
    function Page() {
      const modal = useModalController();
      const [busy, setBusy] = useState(false);
      return (
        <>
          <button type="button" disabled={busy} onClick={() => modal.open()}>
            Open
          </button>
          <Modal modal={modal} title="Dialog">
            <button type="button" onClick={() => setBusy(true)}>
              Start
            </button>
          </Modal>
        </>
      );
    }
    render(
      <Shell>
        <Page />
      </Shell>,
    );
    const opener = screen.getByRole("button", { name: "Open" });
    press(opener);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Start" }));
    expect(opener).toBeDisabled();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await settle();
    expect(document.activeElement).toBe(
      document.getElementById("main-content"),
    );
  });

  test("an opener inside a dialog that is itself fading out is not where focus lands", async () => {
    function Page() {
      const modal = useModalController();
      const [state, setState] = useState("open");
      return (
        <>
          {/* NOTE: stands for the task panel sliding out with the confirmation that deleted its task. */}
          <div role="dialog" aria-label="Panel" data-state={state}>
            <button type="button" onClick={() => modal.open()}>
              Delete
            </button>
          </div>
          <Modal modal={modal} title="Confirm">
            <button type="button" onClick={() => setState("closed")}>
              Panel closes
            </button>
          </Modal>
        </>
      );
    }
    render(
      <Shell>
        <Page />
      </Shell>,
    );
    press(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog", { name: "Confirm" });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Panel closes" }),
    );
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Confirm" })).toBeNull(),
    );
    await settle();
    expect(document.activeElement).toBe(
      document.getElementById("main-content"),
    );
  });

  test("focus another dialog already holds is not taken back when an older one closes underneath", async () => {
    let lower: ModalController | null = null;
    function Page() {
      const first = useModalController();
      const second = useModalController();
      lower = first;
      return (
        <>
          <button type="button" onClick={() => first.open()}>
            First
          </button>
          <Modal modal={first} title="First">
            <button type="button" onClick={() => second.open()}>
              Second
            </button>
          </Modal>
          <Modal modal={second} title="Second dialog">
            <input aria-label="Top field" />
          </Modal>
        </>
      );
    }
    render(
      <Shell>
        <Page />
      </Shell>,
    );
    press(screen.getByRole("button", { name: "First" }));
    const first = await screen.findByRole("dialog", { name: "First" });
    press(within(first).getByRole("button", { name: "Second" }));
    const top = await screen.findByRole("dialog", { name: "Second dialog" });
    const field = within(top).getByRole("textbox", { name: "Top field" });
    field.focus();
    act(() => lower?.close());
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "First" })).toBeNull(),
    );
    await settle();
    expect(document.activeElement).toBe(field);
  });
});
