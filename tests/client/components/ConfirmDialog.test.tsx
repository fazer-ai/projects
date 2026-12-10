/// <reference lib="dom" />

import { afterEach, describe, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useRef } from "react";
import {
  ConfirmDialog,
  type ConfirmPayload,
} from "@/client/components/ConfirmDialog";
import {
  type ModalController,
  useModalController,
} from "@/client/components/Modal";

function Harness({ payload }: { payload: ConfirmPayload }) {
  const confirm = useModalController<ConfirmPayload>();
  // NOTE: open exactly once on mount; the controller's identity changes with its
  // own state, so depending on it would re-open the dialog after it closes.
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current) return;
    openedRef.current = true;
    confirm.open(payload);
  }, [confirm, payload]);
  return <ConfirmDialog modal={confirm} />;
}

const deferred = () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe("ConfirmDialog", () => {
  afterEach(() => {
    cleanup();
  });

  // The message carries what the decision needs (which account, what happens).
  // As a loose paragraph it is on screen but not wired to the dialog, so a
  // screen reader announces the title alone on open.
  test("announces the message as the dialog's description", async () => {
    render(
      <Harness
        payload={{
          title: "Delete this example?",
          message: "Nothing is actually deleted.",
          onConfirm: () => undefined,
        }}
      />,
    );

    expect(await screen.findByRole("dialog")).toHaveAccessibleDescription(
      "Nothing is actually deleted.",
    );
  });

  test("renders the payload's copy", async () => {
    render(
      <Harness
        payload={{
          title: "Delete this example?",
          message: "Nothing is actually deleted.",
          onConfirm: () => undefined,
        }}
      />,
    );

    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Delete this example?",
    );
    expect(
      screen.getByText("Nothing is actually deleted."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeInTheDocument();
  });

  test("uses the payload's labels and danger styling when given", async () => {
    render(
      <Harness
        payload={{
          title: "Demote to user?",
          confirmLabel: "Demote",
          cancelLabel: "Keep admin",
          danger: true,
          onConfirm: () => undefined,
        }}
      />,
    );

    await screen.findByRole("dialog");
    expect(screen.getByRole("button", { name: "Demote" })).toHaveClass(
      "text-error",
    );
    expect(
      screen.getByRole("button", { name: "Keep admin" }),
    ).toBeInTheDocument();
  });

  test("closes once the action resolves", async () => {
    const action = deferred();
    render(
      <Harness
        payload={{ title: "Delete?", onConfirm: () => action.promise }}
      />,
    );
    await screen.findByRole("dialog");

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    // Still open while the action is in flight, with EVERY way out disabled so a
    // half-finished mutation cannot be dismissed. The header's X counts: leaving
    // it pressable-looking offers a control that silently does nothing.
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();

    await act(async () => {
      action.resolve();
      await action.promise;
    });

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  // `busy` is deliberately NOT cleared when the action resolves (the dialog is
  // still mounted and clickable through Radix's exit animation), so the reset
  // has to happen on the next open or the dialog would open permanently busy.
  test("a reopened dialog is not still busy", async () => {
    const action = deferred();
    const modal: { current: ModalController<ConfirmPayload> | null } = {
      current: null,
    };
    function Harness2() {
      const confirm = useModalController<ConfirmPayload>();
      modal.current = confirm;
      return <ConfirmDialog modal={confirm} />;
    }
    render(<Harness2 />);

    const payload: ConfirmPayload = {
      title: "Delete?",
      onConfirm: () => action.promise,
    };
    await act(async () => {
      modal.current?.open(payload);
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    await act(async () => {
      action.resolve();
      await action.promise;
    });
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );

    await act(async () => {
      modal.current?.open({ ...payload, onConfirm: () => undefined });
    });
    await screen.findByRole("dialog");
    expect(screen.getByRole("button", { name: "Confirm" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled();
  });

  // A rejected action means "it failed, let the user retry": the dialog stays
  // open and stops being busy, and the rejection must not escape as an unhandled
  // promise rejection.
  test("stays open when the action rejects", async () => {
    const action = deferred();
    render(
      <Harness
        payload={{ title: "Delete?", onConfirm: () => action.promise }}
      />,
    );
    await screen.findByRole("dialog");

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await act(async () => {
      action.reject(new Error("boom"));
      await action.promise.catch(() => undefined);
    });

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled(),
    );
  });

  test("cancel closes without running the action", async () => {
    let ran = 0;
    render(
      <Harness
        payload={{
          title: "Delete?",
          onConfirm: () => {
            ran += 1;
          },
        }}
      />,
    );
    await screen.findByRole("dialog");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(ran).toBe(0);
  });

  // NOTE: fazer-ai/projects#997 (Codex r1 on #1001). The Admin swaps its section for a refusal notice,
  // which unmounts the dialog with an action still running and closes the controller; a read that lifts
  // the refusal draws a new dialog, and the operator opens another confirmation. The first action,
  // settling late, closes only its own confirmation, never the one opened since.
  test("an action that settles after its dialog left closes nothing it did not answer", async () => {
    const first = deferred();
    const held: { controller: ModalController<ConfirmPayload> | null } = {
      controller: null,
    };
    function Page({ shown }: { shown: boolean }) {
      const confirm = useModalController<ConfirmPayload>();
      held.controller = confirm;
      return shown ? <ConfirmDialog modal={confirm} /> : null;
    }
    const { rerender } = render(<Page shown />);
    act(() =>
      held.controller?.open({
        title: "First?",
        onConfirm: () => first.promise,
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Confirm" }));
    // NOTE: the section leaves (the refusal) and comes back, and another confirmation opens.
    act(() => held.controller?.close());
    rerender(<Page shown={false} />);
    rerender(<Page shown />);
    act(() => held.controller?.open({ title: "Second?", onConfirm: () => {} }));
    expect(await screen.findByText("Second?")).toBeInTheDocument();
    await act(async () => {
      first.resolve();
      await first.promise;
    });
    expect(held.controller?.isOpen).toBe(true);
    expect(screen.getByText("Second?")).toBeInTheDocument();
  });
});
