/// <reference lib="dom" />

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  test,
} from "bun:test";
import * as Dialog from "@radix-ui/react-dialog";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import {
  type ToastOptions,
  ToastProvider,
  toastDuration,
  useToast,
} from "@/client/components/Toast";
import i18n from "@/client/lib/i18n";
import { toastTexts } from "../utils/toasts";

function Trigger({
  message,
  type,
  id,
}: {
  message: string;
  type?: "success" | "error" | "warning" | "info";
  id?: string;
}) {
  const { showToast } = useToast();
  return (
    <button type="button" onClick={() => showToast(message, type, id)}>
      fire
    </button>
  );
}

describe("Toast", () => {
  afterEach(() => cleanup());

  // NOTE: Radix arms one window.setTimeout with the toast's duration and arms none for an infinite
  // one, so the delays it asks for say whether a toast closes on its own, without waiting.
  function armedDelays(fire: () => void) {
    const delays: number[] = [];
    const original = window.setTimeout;
    window.setTimeout = ((
      handler: TimerHandler,
      delay?: number,
      ...rest: unknown[]
    ) => {
      delays.push(delay ?? 0);
      return original(handler, delay, ...rest);
    }) as typeof window.setTimeout;
    try {
      fire();
    } finally {
      window.setTimeout = original;
    }
    return delays;
  }

  function Raise({ persistent }: { persistent: boolean }) {
    const { showToast } = useToast();
    return (
      <button
        type="button"
        onClick={() =>
          showToast("New version", "info", {
            id: "update",
            persistent,
            action: { label: "Reload", onClick: () => {} },
          })
        }
      >
        fire
      </button>
    );
  }

  test("a persistent toast arms no dismiss timer; the same toast without it does", () => {
    const view = render(
      <ToastProvider>
        <Raise persistent />
      </ToastProvider>,
    );
    const persistent = armedDelays(() =>
      act(() => screen.getByRole("button", { name: "fire" }).click()),
    );
    expect(persistent.filter((delay) => delay >= 5000)).toEqual([]);
    view.unmount();
    render(
      <ToastProvider>
        <Raise persistent={false} />
      </ToastProvider>,
    );
    const timed = armedDelays(() =>
      act(() => screen.getByRole("button", { name: "fire" }).click()),
    );
    expect(timed.filter((delay) => delay >= 5000)).toEqual([10_000]);
  });

  test("shows toast message when showToast is called", () => {
    render(
      <ToastProvider>
        <Trigger message="Saved" type="success" />
      </ToastProvider>,
    );
    const button = screen.getByRole("button", { name: "fire" });
    act(() => button.click());
    expect(screen.getByText("Saved")).toBeInTheDocument();
  });

  test("updates existing toast by id instead of stacking", () => {
    const view = render(
      <ToastProvider>
        <Trigger message="First" id="same" />
      </ToastProvider>,
    );
    act(() => screen.getByRole("button", { name: "fire" }).click());
    view.rerender(
      <ToastProvider>
        <Trigger message="Second" id="same" />
      </ToastProvider>,
    );
    act(() => screen.getByRole("button", { name: "fire" }).click());
    expect(screen.queryByText("First")).not.toBeInTheDocument();
    expect(screen.getAllByText("Second")).toHaveLength(1);
  });

  test("an action button runs its callback and dismisses the toast", async () => {
    let undone = 0;
    function WithAction() {
      const { showToast } = useToast();
      return (
        <button
          type="button"
          onClick={() =>
            showToast("Task completed", "success", {
              stack: true,
              action: { label: "Undo", onClick: () => undone++ },
            })
          }
        >
          fire
        </button>
      );
    }
    render(
      <ToastProvider>
        <WithAction />
      </ToastProvider>,
    );
    act(() => screen.getByRole("button", { name: "fire" }).click());
    const undo = screen.getByRole("button", { name: "Undo" });
    act(() => undo.click());
    expect(undone).toBe(1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    expect(screen.queryByText("Task completed")).not.toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#1417. Raises one toast per click, the options of each click in turn, all in
  // the slot "same". Where the button goes is CSS alone, and is proven in layout-tests/toast.test.ts.
  function raiseInTurn(
    ...toasts: { message: string; options?: Omit<ToastOptions, "id"> }[]
  ) {
    function Raiser() {
      const { showToast } = useToast();
      return (
        <button
          type="button"
          onClick={() => {
            const next = toasts.shift();
            if (next)
              showToast(next.message, "info", { ...next.options, id: "same" });
          }}
        >
          fire
        </button>
      );
    }
    render(
      <ToastProvider>
        <Raiser />
      </ToastProvider>,
    );
    const fire = () =>
      act(() => screen.getByRole("button", { name: "fire" }).click());
    fire();
    return { fire };
  }
  const undoWith = (onClick: () => void) => ({ label: "Undo", onClick });
  const undo = undoWith(() => {});

  test("a replacement shows its own description, and none when it brings none", () => {
    const { fire } = raiseInTurn(
      { message: "Failed", options: { description: "Old." } },
      { message: "Failed", options: { description: "New." } },
      { message: "Saved" },
    );
    expect(toastTexts()).toEqual(["Failed Old."]);
    fire();
    expect(toastTexts()).toEqual(["Failed New."]);
    fire();
    expect(toastTexts()).toEqual(["Saved"]);
  });

  test("a failure line passed whole shows what happened and what to do apart", () => {
    raiseInTurn({
      message:
        "Something went wrong on the server. Try again in a few moments.",
    });
    expect(
      screen.getByText("Something went wrong on the server."),
    ).toBeInTheDocument();
    expect(screen.getByText("Try again in a few moments.")).toBeInTheDocument();
  });

  test("one message for two reasons is two toasts, and for the same reason one", () => {
    const reasons = ["Taken.", "Offline.", "Offline."];
    function Raiser() {
      const { showToast } = useToast();
      return (
        <button
          type="button"
          onClick={() =>
            showToast("Failed", "error", { description: reasons.shift() })
          }
        >
          fire
        </button>
      );
    }
    render(
      <ToastProvider>
        <Raiser />
      </ToastProvider>,
    );
    for (let click = 0; click < 3; click++)
      act(() => screen.getByRole("button", { name: "fire" }).click());
    expect(toastTexts()).toEqual(["Failed Taken.", "Failed Offline."]);
  });

  test("a toast stays longer the longer its text, from 5 to 10 s, and 10 s with an action", () => {
    expect(toastDuration("Saved", false)).toBe(5_000);
    expect(toastDuration("a".repeat(100), false)).toBeGreaterThan(5_000);
    expect(toastDuration("a".repeat(100), false)).toBeLessThan(10_000);
    expect(toastDuration("a".repeat(300), false)).toBe(10_000);
    expect(toastDuration("Saved", true)).toBe(10_000);
  });

  test.each<[string, Omit<ToastOptions, "id">, number]>([
    ["no option", {}, 5_000],
    ["an action", { action: undo }, 10_000],
    ["a long description", { description: "a".repeat(300) }, 10_000],
  ])("the dismiss timer of a toast with %s", (_, options, expected) => {
    const delays = armedDelays(() =>
      raiseInTurn({ message: "Saved", options }),
    );
    expect([...new Set(delays.filter((delay) => delay >= 5_000))]).toEqual([
      expected,
    ]);
  });

  // NOTE: fazer-ai/projects#1464. Radix cancels the click of a press that moved to the right, so it does
  // not close the toast on it, and from 50 px on the move itself dismisses the toast.
  describe("the action, whatever the mouse does", () => {
    const press = (button: HTMLElement, moved: number) => {
      button.setPointerCapture = () => {};
      button.hasPointerCapture = () => false;
      const at = (clientX: number) => ({ button: 0, clientX, clientY: 0 });
      fireEvent.pointerDown(button, at(0));
      fireEvent.pointerMove(button, at(moved));
      fireEvent.pointerUp(button, at(moved));
      fireEvent.click(button);
    };
    // NOTE: an exit animation, which is what keeps the button on screen after the first click.
    const exit = document.createElement("style");
    exit.textContent = "[data-state=closed] { animation-name: exit }";
    beforeEach(() => document.head.append(exit));
    afterEach(() => exit.remove());

    test.each([
      ["a click", [0], 1],
      ["a double click", [0, 0], 1],
      ["a click that drags", [49], 1],
      ["a swipe that dismisses the toast", [50], 0],
    ] as [string, number[], number][])(
      "%s closes the toast, and `onDismiss` is told once",
      async (_, moves, runs) => {
        const onClick = mock(() => {});
        const onDismiss = mock(() => {});
        raiseInTurn({
          message: "New version",
          options: { action: undoWith(onClick), onDismiss },
        });
        const button = screen.getByRole("button", { name: "Undo" });
        for (const moved of moves) press(button, moved);
        expect(onClick).toHaveBeenCalledTimes(runs);
        expect(onDismiss).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(button).not.toBeInTheDocument());
      },
    );

    test("the action hands the focus it held to the toasts' list", () => {
      raiseInTurn({ message: "Discarded", options: { action: undo } });
      const button = screen.getByRole("button", { name: "Undo" });
      act(() => button.focus());
      fireEvent.click(button);
      expect(document.activeElement).toBe(button.closest("ol"));
    });

    test("a tap on a toast whose time just ran out still runs the action", () => {
      jest.useFakeTimers();
      try {
        const onClick = mock(() => {});
        const onDismiss = mock(() => {});
        raiseInTurn({
          message: "Discarded",
          options: { action: undoWith(onClick), onDismiss },
        });
        const button = screen.getByRole("button", { name: "Undo" });
        act(() => jest.advanceTimersByTime(10_000));
        expect(button.closest("li")).toHaveAttribute("data-state", "closed");
        press(button, 0);
        expect(onClick).toHaveBeenCalledTimes(1);
        expect(onDismiss).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    test("a toast the action raises in the same slot stays", () => {
      const { fire } = raiseInTurn(
        { message: "First", options: { action: undoWith(() => fire()) } },
        { message: "Second" },
      );
      press(screen.getByRole("button", { name: "Undo" }), 15);
      expect(screen.getByText("Second").closest("li")).toHaveAttribute(
        "data-state",
        "open",
      );
    });
  });

  // NOTE: fazer-ai/projects#61, Codex r6. A modal opened before any toast hides everything outside
  // it from screen readers (Radix's `hideOthers`); a toast raised from inside it must still be read
  // out, which it is when Radix puts the announcement in the body at that moment.
  test("a toast raised while a modal is open is still read out", async () => {
    render(
      <ToastProvider>
        <Dialog.Root defaultOpen>
          <Dialog.Portal>
            <Dialog.Content aria-describedby={undefined}>
              <Dialog.Title>Move task</Dialog.Title>
              <Trigger message="Could not move the task." type="error" />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </ToastProvider>,
    );
    act(() => screen.getByRole("button", { name: "fire" }).click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    const heard = [
      ...document.querySelectorAll(
        '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"]',
      ),
    ]
      .filter((element) => !element.closest('[aria-hidden="true"]'))
      .map((element) => element.textContent ?? "")
      .filter((text) => text.includes("Could not move the task."));
    expect(heard).toHaveLength(1);
  });

  // NOTE: fazer-ai/projects#275. Each toast is a Radix layer, and a layer older than a modal one
  // gets an inline `pointer-events: none`: a toast on screen when a dialog opened painted over it
  // and let every click through. The real clicks are in layout-tests/layout.test.ts; this
  // holds the style that decides them.
  test("a toast on screen before a modal opens keeps the mouse", () => {
    render(
      <ToastProvider>
        <Trigger message="A new version is available." />
        <Dialog.Root>
          <Dialog.Trigger>open</Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Content aria-describedby={undefined}>
              <Dialog.Title>Task</Dialog.Title>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      </ToastProvider>,
    );
    act(() => screen.getByRole("button", { name: "fire" }).click());
    act(() => screen.getByRole("button", { name: "open" }).click());
    expect(document.body.style.pointerEvents).toBe("none");
    const toast = document.querySelector<HTMLElement>(
      "li[data-swipe-direction]",
    );
    expect(toast?.style.pointerEvents).toBe("auto");
  });

  // NOTE: fazer-ai/projects#350. Radix announces each toast as its provider's `label` followed by
  // the message, and names the toasts' region with the viewport's `label`; both defaulted to English
  // ("Notification", "Notifications ({hotkey})") in every locale. They follow the reader's language,
  // and a switch applies to what is on screen without a reload.
  test("the announcement and the toasts' region follow the reader's language", async () => {
    const announced = () =>
      [...document.querySelectorAll('[role="status"][aria-live]')]
        .map((element) => element.textContent ?? "")
        .filter((text) => text.includes("Tarefa concluída"));
    const original = i18n.language;
    await act(() => i18n.changeLanguage("pt-BR"));
    try {
      render(
        <ToastProvider>
          <Trigger message="Tarefa concluída" />
        </ToastProvider>,
      );
      expect(
        screen.getByRole("region", { name: "Notificações (F8)" }),
      ).toBeDefined();
      act(() => screen.getByRole("button", { name: "fire" }).click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(announced()).toEqual(["Notificação Tarefa concluída"]);

      await act(() => i18n.changeLanguage("en"));
      expect(
        screen.getByRole("region", { name: "Notifications (F8)" }),
      ).toBeDefined();
      act(() => screen.getByRole("button", { name: "fire" }).click());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      expect(announced()).toContain("Notification Tarefa concluída");
    } finally {
      await act(() => i18n.changeLanguage(original));
    }
  });

  test("throws when useToast used outside provider", () => {
    function Consumer() {
      useToast();
      return null;
    }
    expect(() => render(<Consumer />)).toThrow(/ToastProvider/);
  });

  // NOTE: fazer-ai/projects#1366.
  test("onDismiss is told when the person closes the toast, not when the app does", async () => {
    let toast: ReturnType<typeof useToast> | null = null;
    const Grab = () => {
      toast = useToast();
      return null;
    };
    render(
      <ToastProvider>
        <Grab />
      </ToastProvider>,
    );
    const closed: string[] = [];
    const raise = (name: string) =>
      act(() =>
        toast?.showToast(name, "error", {
          id: "one",
          persistent: true,
          onDismiss: () => closed.push(name),
        }),
      );
    await raise("A");
    await raise("B");
    await act(async () => toast?.dismissToast("one"));
    expect(closed).toEqual([]);
    await raise("C");
    fireEvent.click(
      screen.getAllByRole("button", { name: "Dismiss" }).at(-1) as HTMLElement,
    );
    expect(closed).toEqual(["C"]);
    await raise("D");
    await raise("E");
    fireEvent.click(
      screen.getAllByRole("button", { name: "Dismiss" }).at(-1) as HTMLElement,
    );
    expect(closed).toEqual(["C", "E"]);
  });

  // NOTE: fazer-ai/projects#263. A board raises a persistent toast while its list may be out of
  // date and takes it away once a read lands.
  test("dismissToast closes the open toast with that id, and leaves the others", async () => {
    let toast: ReturnType<typeof useToast> | null = null;
    function Probe() {
      toast = useToast();
      return null;
    }
    render(
      <ToastProvider>
        <Probe />
      </ToastProvider>,
    );
    act(() => {
      toast?.showToast("Stale", "warning", { id: "stale", persistent: true });
      toast?.showToast("Other", "info", { id: "other", persistent: true });
    });
    expect(screen.getByText("Stale")).toBeInTheDocument();

    act(() => toast?.dismissToast("stale"));
    await act(async () => new Promise((r) => setTimeout(r, 300)));

    expect(screen.queryByText("Stale")).toBeNull();
    expect(screen.getByText("Other")).toBeInTheDocument();
  });

  test("a toast raised again under the id right after it was dismissed stays", async () => {
    let toast: ReturnType<typeof useToast> | null = null;
    function Probe() {
      toast = useToast();
      return null;
    }
    render(
      <ToastProvider>
        <Probe />
      </ToastProvider>,
    );
    act(() => {
      toast?.showToast("Stale", "warning", { id: "stale", persistent: true });
    });

    act(() => {
      toast?.dismissToast("stale");
      toast?.showToast("Stale again", "warning", {
        id: "stale",
        persistent: true,
      });
    });
    await act(async () => new Promise((r) => setTimeout(r, 300)));

    expect(screen.getByText("Stale again")).toBeInTheDocument();
  });

  // NOTE: fazer-ai/projects#351. Radix announces a toast as its label, the message's text and the
  // action's `altText`, each a text node of its own with nothing between them, so "Task completed"
  // and "Undo" were read out as "Task completedUndo". Recorded as the announcer is written, since it
  // lives one second.
  describe("the announcement of a toast with an action", () => {
    function Announce({
      message,
      description,
      action,
    }: {
      message: string;
      description?: string;
      action?: string;
    }) {
      const { showToast } = useToast();
      return (
        <button
          type="button"
          onClick={() =>
            showToast(message, "success", {
              stack: true,
              description,
              action: action ? { label: action, onClick: () => {} } : undefined,
            })
          }
        >
          raise
        </button>
      );
    }

    async function announced(ui: ReactNode): Promise<string[]> {
      const heard: string[] = [];
      const observer = new MutationObserver(() => {
        for (const element of document.querySelectorAll(
          '[role="status"][aria-live]',
        )) {
          const text = element.textContent ?? "";
          if (text && !heard.includes(text)) heard.push(text);
        }
      });
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        characterData: true,
      });
      try {
        render(<ToastProvider>{ui}</ToastProvider>);
        act(() => screen.getByRole("button", { name: "raise" }).click());
        // NOTE: Radix writes the text two animation frames after the toast mounts, which a loaded
        // runner can push past any fixed delay; the wait is on the announcement itself.
        await waitFor(() => expect(heard).not.toHaveLength(0));
      } finally {
        observer.disconnect();
      }
      return heard;
    }

    test("the message and the action are read as two sentences", async () => {
      expect(
        await announced(<Announce message="Task completed" action="Undo" />),
      ).toEqual(["Notification Task completed. Undo"]);
    });

    test.each([
      ["Could not save", "Try again", "Could not save. Try again. Undo"],
      ["Could not save.", "Try again.", "Could not save. Try again. Undo"],
    ])(
      "%p, its description %p and the action are read as three sentences",
      async (message, description, heard) => {
        expect(
          await announced(
            <Announce
              message={message}
              description={description}
              action="Undo"
            />,
          ),
        ).toEqual([`Notification ${heard}`]);
      },
    );

    test("a message that ends in punctuation keeps it single", async () => {
      expect(
        await announced(<Announce message="Task completed." action="Undo" />),
      ).toEqual(["Notification Task completed. Undo"]);
      cleanup();
      expect(
        await announced(<Announce message="Are you sure?" action="Undo" />),
      ).toEqual(["Notification Are you sure? Undo"]);
      cleanup();
      expect(
        await announced(<Announce message="Moved to Inbox!" action="Undo" />),
      ).toEqual(["Notification Moved to Inbox! Undo"]);
      cleanup();
      expect(
        await announced(<Announce message="Archiving…" action="Undo" />),
      ).toEqual(["Notification Archiving… Undo"]);
      cleanup();
      const [trailing] = await announced(
        <Announce message={"Task completed.\n"} action="Undo" />,
      );
      expect(trailing).not.toMatch(/\.\s*\./);
      expect(trailing?.endsWith(" Undo")).toBe(true);
    });

    test("punctuation inside the message is not the end of it", async () => {
      expect(
        await announced(
          <Announce message="Moved to Q3: Budget" action="Undo" />,
        ),
      ).toEqual(["Notification Moved to Q3: Budget. Undo"]);
    });

    test("a toast without an action is read as before", async () => {
      expect(await announced(<Announce message="Task completed" />)).toEqual([
        "Notification Task completed",
      ]);
    });

    test("the button keeps its own name, Undo, for the eye, the keyboard and a screen reader", async () => {
      await announced(<Announce message="Task completed" action="Undo" />);
      const button = screen.getByRole("button", { name: "Undo" });
      expect(button.textContent).toBe("Undo");
      expect(button.getAttribute("aria-label")).toBeNull();
    });

    test("in pt-BR", async () => {
      const original = i18n.language;
      await act(() => i18n.changeLanguage("pt-BR"));
      try {
        expect(
          await announced(
            <Announce message="Tarefa concluída" action="Desfazer" />,
          ),
        ).toEqual(["Notificação Tarefa concluída. Desfazer"]);
        expect(screen.getByRole("button", { name: "Desfazer" })).toBeDefined();
      } finally {
        await act(() => i18n.changeLanguage(original));
      }
    });
  });
});

// NOTE: fazer-ai/projects#535, a port of fazer-ai/bunfire#380. A toast raised again while open
// replaces it; without an id its slot is the type and the message.
describe("repeated toasts (fazer-ai/projects#535)", () => {
  afterEach(() => cleanup());

  function renderProbe() {
    const ref: { toast: ReturnType<typeof useToast> | null } = { toast: null };
    function Probe() {
      ref.toast = useToast();
      return null;
    }
    render(
      <ToastProvider>
        <Probe />
      </ToastProvider>,
    );
    return ref;
  }

  test("the same message raised again without an id replaces the open toast", () => {
    const ref = renderProbe();
    act(() => ref.toast?.showToast("Link copied", "success"));
    const first = screen.getByText("Link copied");
    act(() => {
      ref.toast?.showToast("Link copied", "success");
      ref.toast?.showToast("Link copied", "success");
    });
    expect(screen.getAllByText("Link copied")).toHaveLength(1);
    // NOTE: a new node is a remounted Radix root, which is what restarts its dismiss timer.
    expect(screen.getByText("Link copied")).not.toBe(first);
  });

  test("the same message with another type is another toast", () => {
    const ref = renderProbe();
    act(() => {
      ref.toast?.showToast("Done", "success");
      ref.toast?.showToast("Done", "error");
    });
    expect(screen.getAllByText("Done")).toHaveLength(2);
  });

  test("a translatable message collapses by its key", () => {
    const ref = renderProbe();
    const saved = { key: "test.saved", defaultValue: "Saved" };
    act(() => {
      ref.toast?.showToast(saved, "success");
      ref.toast?.showToast(saved, "success");
    });
    expect(screen.getAllByText("Saved")).toHaveLength(1);
  });

  test("a toast raised with `stack: true` shows beside the open one", () => {
    const ref = renderProbe();
    act(() => {
      ref.toast?.showToast("Uploaded", "success", { stack: true });
      ref.toast?.showToast("Uploaded", "success", { stack: true });
    });
    expect(screen.getAllByText("Uploaded")).toHaveLength(2);
  });

  // NOTE: two Undo toasts with one message are about two different things; collapsing them would
  // take the first Undo away.
  test("toasts with an action that stack keep each its own action", () => {
    const ref = renderProbe();
    const undone: string[] = [];
    act(() => {
      for (const task of ["a", "b"])
        ref.toast?.showToast("Task completed", "success", {
          stack: true,
          action: { label: "Undo", onClick: () => undone.push(task) },
        });
    });
    const undos = screen.getAllByRole("button", { name: "Undo" });
    expect(undos).toHaveLength(2);
    for (const undo of undos) act(() => undo.click());
    expect(undone.sort()).toEqual(["a", "b"]);
  });

  test("a toast with an action must say whether it stacks or which id it takes", () => {
    function Typed() {
      const { showToast } = useToast();
      const action = { label: "Undo", onClick: () => {} };
      // @ts-expect-error an action with neither an id nor `stack: true`
      showToast("Task completed", "success", { action });
      showToast("Task completed", "success", { id: "undo", action });
      showToast("Task completed", "success", { action, stack: true });
      return null;
    }
    expect(Typed).toBeFunction();
  });
});
